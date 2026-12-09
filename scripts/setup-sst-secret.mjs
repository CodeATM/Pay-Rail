/**
 * Idempotent SST secret setup.
 *
 * Every SST secret is registered in SECRET_MANIFEST. For each entry the script
 * reads the value from the shell or the repository-root .env, validates it and
 * writes the SST secret for one stage only when it is missing or changed. Local
 * fingerprints under .sst/secrets/ prevent repeat AWS writes.
 */
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { config as loadDotEnvFile } from "dotenv";

export const ALLOWED_STAGES = ["dev", "staging", "production"];
export const PRODUCTION_CONFIRMATION = "DEPLOY PRODUCTION";
export const CI_SETUP_FLAG = "PAYRAIL_CI_SECRET_SETUP";

const ROOT = fileURLToPath(new URL("..", import.meta.url));
const SST_CLI = fileURLToPath(new URL("../node_modules/sst/bin/sst.mjs", import.meta.url));
const LOCAL_HOSTS = new Set(["localhost", "127.0.0.1", "::1"]);
const VERIFIED_TLS_MODES = new Set(["require", "verify-ca", "verify-full"]);

export function loadDotEnv(path = resolve(ROOT, ".env")) {
  if (!existsSync(path)) return false;
  // Shell values win; .env fills the gaps.
  loadDotEnvFile({ path, quiet: true });
  return true;
}

export function parseSecretSetupArgs(argv = process.argv.slice(2)) {
  let stage;
  const flags = new Set();

  for (const arg of argv) {
    if (arg === "--force") flags.add("force");
    else if (arg === "--dry-run") flags.add("dryRun");
    else if (arg === "--ci") flags.add("ci");
    else if (arg.startsWith("--")) throw new Error(`Unknown option: ${arg}`);
    else if (!stage) stage = arg;
    else throw new Error("Only one stage may be supplied.");
  }

  return {
    stage: stage ?? process.env.SST_STAGE ?? "dev",
    force: flags.has("force"),
    dryRun: flags.has("dryRun"),
    ci: flags.has("ci"),
  };
}

export function validatePooledUrl(value, label = "DATABASE_URL") {
  const failures = [];

  if (!value) {
    failures.push(`${label} is empty. Set it in .env or in the shell.`);
    return failures;
  }

  try {
    const url = new URL(value);
    if (url.protocol !== "postgresql:" && url.protocol !== "postgres:") {
      failures.push(`${label} must be a PostgreSQL connection string.`);
    }
    if (!url.hostname) failures.push(`${label} has no hostname.`);
    if (!url.pathname.slice(1)) failures.push(`${label} has no database name.`);

    const sslMode = url.searchParams.get("sslmode")?.toLowerCase();
    if (!LOCAL_HOSTS.has(url.hostname) && !VERIFIED_TLS_MODES.has(sslMode ?? "")) {
      failures.push(
        `Remote ${label} must specify sslmode=require, verify-ca or verify-full.`,
      );
    }
  } catch {
    failures.push(`${label} is not a valid URL.`);
  }

  return failures;
}

/**
 * Single source of truth for SST secrets. Add one entry for every
 * `new sst.Secret(...)` in infrastructure/sst.config.ts:
 *
 * - name:         SST secret name
 * - envVar:       shell/.env variable supplying the value
 * - githubSecret: lowercase secret declared in .github/workflows/deploy.yml
 * - validate:     optional (value, envVar) => string[] returning failure messages
 */
function validateResendApiKey(value, label = "RESEND_API_KEY") {
  const failures = [];
  if (!value) {
    failures.push(`${label} is empty. Set it in .env or in the shell.`);
    return failures;
  }
  if (/\s/.test(value)) {
    failures.push(`${label} must not contain whitespace.`);
  }
  if (!/^re_[A-Za-z0-9_-]+$/.test(value)) {
    failures.push(`${label} must look like a Resend API key (re_...).`);
  }
  return failures;
}

export const SECRET_MANIFEST = Object.freeze([
  Object.freeze({
    name: "DatabaseUrl",
    envVar: "DATABASE_URL",
    githubSecret: "database_url",
    validate: validatePooledUrl,
  }),
  Object.freeze({
    name: "ResendApiKey",
    envVar: "RESEND_API_KEY",
    githubSecret: "resend_api_key",
    validate: validateResendApiKey,
  }),
]);

export function fingerprintFor(value) {
  return createHash("sha256").update(value).digest("hex");
}

export function fingerprintPath(stage, secretName) {
  return resolve(ROOT, ".sst", "secrets", `${secretName}-${stage}.sha256`);
}

export function readFingerprint(stage, secretName) {
  const path = fingerprintPath(stage, secretName);
  return existsSync(path) ? readFileSync(path, "utf8").trim() : undefined;
}

export function writeFingerprint(stage, secretName, hash) {
  const path = fingerprintPath(stage, secretName);
  mkdirSync(resolve(ROOT, ".sst", "secrets"), { recursive: true });
  writeFileSync(path, `${hash}\n`, "utf8");
}

function isCiAuthorized(env, ci) {
  return ci === true && env.GITHUB_ACTIONS === "true" && env[CI_SETUP_FLAG] === "true";
}

/**
 * @param {{ stage: string, env: Record<string, string | undefined>, secrets?: Array,
 *   force?: boolean, dryRun?: boolean, ci?: boolean, existingSecretNames?: Set<string>,
 *   readFingerprint?: Function }} input
 */
export function planSecretSetup({
  stage,
  env,
  secrets = SECRET_MANIFEST,
  force = false,
  dryRun = false,
  ci = false,
  existingSecretNames,
  readFingerprint: readFp = readFingerprint,
}) {
  const failures = [];

  if (!ALLOWED_STAGES.includes(stage)) {
    failures.push(`Unsupported stage "${stage ?? ""}". Allowed: ${ALLOWED_STAGES.join(", ")}.`);
  }
  if (ci && !isCiAuthorized(env, ci)) {
    failures.push(
      `CI secret setup requires GITHUB_ACTIONS=true and ${CI_SETUP_FLAG}=true.`,
    );
  }
  if (
    stage === "production" &&
    !isCiAuthorized(env, ci) &&
    env.CONFIRM_PRODUCTION !== PRODUCTION_CONFIRMATION
  ) {
    failures.push(`Production requires CONFIRM_PRODUCTION="${PRODUCTION_CONFIRMATION}".`);
  }

  const items = [];
  for (const secret of secrets) {
    const value = env[secret.envVar] ?? "";
    if (!value) {
      failures.push(`${secret.envVar} is empty. Set it in .env or in the shell.`);
    } else if (secret.validate) {
      failures.push(...secret.validate(value, secret.envVar));
    }
  }

  if (failures.length > 0) {
    return { ok: false, failures, stage, items: [], needsSecretCheck: false };
  }

  for (const secret of secrets) {
    const value = env[secret.envVar];
    const hash = fingerprintFor(value);
    const current = readFp(stage, secret.name);
    const exists = existingSecretNames?.has(secret.name);
    let action;
    let reason;

    if (force) {
      action = "set";
      reason = "forced";
    } else if (current !== hash) {
      action = "set";
      reason = `${secret.envVar} changed`;
    } else if (dryRun) {
      action = "skip";
      reason = "fingerprint matches";
    } else if (exists === false) {
      action = "set";
      reason = "secret is missing";
    } else if (exists === true) {
      action = "skip";
      reason = "fingerprint matches and secret exists";
    } else {
      action = "check";
      reason = "fingerprint matches; verifying secret exists";
    }

    items.push({
      name: secret.name,
      envVar: secret.envVar,
      action,
      reason,
      hash,
      value,
    });
  }

  return {
    ok: true,
    failures: [],
    stage,
    items,
    needsSecretCheck: items.some((item) => item.action === "check"),
  };
}

export function formatSecretPlan(plan) {
  const lines = [`Stage: ${plan.stage}`];
  for (const item of plan.items) {
    lines.push(
      `Secret: ${item.name} (from ${item.envVar})`,
      `Action: ${item.action}`,
      `Reason: ${item.reason}`,
      `Value from ${item.envVar}: [REDACTED]`,
    );
  }
  return lines.join("\n");
}

function redact(value, output) {
  return String(output ?? "").split(value).join("[REDACTED]");
}

function escapeRegExp(value) {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function sstArgs(args) {
  return [SST_CLI, ...args];
}

/** Returns the subset of manifest secret names that exist for the stage. */
export function listSstSecretNames(stage, secrets = SECRET_MANIFEST) {
  const result = spawnSync(process.execPath, sstArgs(["secret", "list", "--stage", stage]), {
    cwd: ROOT,
    encoding: "utf8",
  });
  if (result.error) throw result.error;

  const output = `${result.stdout ?? ""}${result.stderr ?? ""}`;
  if (result.status === 0) {
    return new Set(
      secrets
        .filter((secret) => new RegExp(`\\b${escapeRegExp(secret.name)}\\b`).test(output))
        .map((secret) => secret.name),
    );
  }
  if (/no secrets found/i.test(output)) return new Set();
  throw new Error(`Unable to list SST secrets: ${output.trim()}`);
}

export function applySecretSetup(stage, name, value) {
  const result = spawnSync(
    process.execPath,
    sstArgs(["secret", "set", name, value, "--stage", stage]),
    { cwd: ROOT, encoding: "utf8" },
  );
  if (result.error) throw result.error;
  if (result.status !== 0) {
    const output = `${result.stdout ?? ""}${result.stderr ?? ""}`;
    throw new Error(`Failed to set ${name} for stage ${stage}: ${redact(value, output).trim()}`);
  }
}

function isDirectExecution() {
  const entry = process.argv[1];
  return Boolean(entry) && resolve(entry) === fileURLToPath(import.meta.url);
}

if (isDirectExecution()) {
  try {
    const options = parseSecretSetupArgs();
    loadDotEnv();
    const env = process.env;

    let plan = planSecretSetup({ ...options, env });
    if (plan.ok && plan.needsSecretCheck) {
      plan = planSecretSetup({
        ...options,
        env,
        existingSecretNames: listSstSecretNames(options.stage),
      });
    }

    if (!plan.ok) {
      console.error("SST secret setup failed:");
      for (const failure of plan.failures) console.error(`- ${failure}`);
      process.exit(1);
    }

    console.log(formatSecretPlan(plan));

    if (!options.dryRun) {
      for (const item of plan.items) {
        if (item.action !== "set") continue;
        applySecretSetup(options.stage, item.name, item.value);
        writeFingerprint(options.stage, item.name, item.hash);
        console.log(`Stored ${item.name} for stage ${options.stage}.`);
      }
    }
  } catch (error) {
    console.error(`SST secret setup failed: ${error instanceof Error ? error.message : String(error)}`);
    process.exit(1);
  }
}
