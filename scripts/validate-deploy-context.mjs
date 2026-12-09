/**
 * Fail-closed deployment context validator.
 *
 * The context-only mode runs before AWS credentials or database secrets are
 * available. The default mode also validates both Neon URLs before OIDC login.
 */
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";

export const REQUIRED_REGION = "eu-north-1";

export const STAGE_MAP = Object.freeze({
  dev: { environment: "development", branch: "refs/heads/dev" },
  staging: { environment: "staging", branch: "refs/heads/staging" },
  production: { environment: "production", branch: "refs/heads/main" },
});

export const ALLOWED_EVENTS = Object.freeze(new Set(["push", "workflow_dispatch"]));

const digits = /^\d+$/;

function addFailure(failures, message) {
  failures.push(message);
}

function validateNumericId(label, value, failures) {
  if (!value) {
    addFailure(failures, `${label} is required.`);
    return false;
  }
  if (!digits.test(value)) {
    addFailure(failures, `${label} must contain digits only.`);
    return false;
  }
  return true;
}

function validateDatabaseUrl(label, value, expectedDbName, failures) {
  if (!value) {
    addFailure(failures, `${label} is empty.`);
    return null;
  }

  try {
    const url = new URL(value);
    if (url.protocol !== "postgresql:" && url.protocol !== "postgres:") {
      addFailure(failures, `${label} must be a PostgreSQL connection string.`);
    }
    if (!url.hostname) {
      addFailure(failures, `${label} has no hostname.`);
    }

    const databaseName = decodeURIComponent(url.pathname.slice(1));
    if (!databaseName) {
      addFailure(failures, `${label} has no database name.`);
    } else if (expectedDbName && databaseName !== expectedDbName) {
      addFailure(
        failures,
        `${label} points at database "${databaseName}", expected "${expectedDbName}".`,
      );
    }

    const sslMode = url.searchParams.get("sslmode")?.toLowerCase();
    if (sslMode === "disable") {
      addFailure(failures, `${label} must not disable TLS.`);
    } else if (sslMode === "no-verify" || sslMode === "prefer") {
      addFailure(failures, `${label} must use a verified TLS mode.`);
    } else if (!["require", "verify-ca", "verify-full"].includes(sslMode ?? "")) {
      addFailure(failures, `${label} must specify sslmode=require, verify-ca or verify-full.`);
    }
    return url.hostname;
  } catch {
    addFailure(failures, `${label} is not a valid URL.`);
    return null;
  }
}

/**
 * @param {NodeJS.ProcessEnv | Record<string, string | undefined>} env
 * @param {{ checkDatabase?: boolean }} options
 */
export function validateDeployContext(env = process.env, options = {}) {
  const { checkDatabase = true } = options;
  const failures = [];
  const stage = env.STAGE ?? "";
  const expectedStage = STAGE_MAP[stage];

  if (!expectedStage) {
    addFailure(
      failures,
      `Unsupported stage "${stage}". Allowed: ${Object.keys(STAGE_MAP).join(", ")}.`,
    );
  } else {
    const environment = env.ENVIRONMENT ?? "";
    const ref = env.GITHUB_REF ?? "";
    const refType = env.GITHUB_REF_TYPE ?? "";

    if (environment !== expectedStage.environment) {
      addFailure(
        failures,
        `Stage "${stage}" requires GitHub environment "${expectedStage.environment}", got "${environment}".`,
      );
    }
    if (ref !== expectedStage.branch) {
      addFailure(
        failures,
        `Stage "${stage}" may only deploy from ${expectedStage.branch}, got "${ref}".`,
      );
    }
    if (refType !== "branch") {
      addFailure(
        failures,
        `Deployment ref must be a branch, got "${refType || "(empty)"}".`,
      );
    }
  }

  const event = env.EVENT_NAME ?? "";
  if (!ALLOWED_EVENTS.has(event)) {
    addFailure(
      failures,
      `Event "${event || "(empty)"}" is not permitted. Allowed: ${[...ALLOWED_EVENTS].join(", ")}.`,
    );
  }

  const repository = env.GITHUB_REPOSITORY ?? "";
  const expectedRepository = env.EXPECTED_REPOSITORY ?? "";
  if (!repository) addFailure(failures, "GITHUB_REPOSITORY is required.");
  if (!expectedRepository) {
    addFailure(failures, "Repository variable PAYRAIL_REPOSITORY is required.");
  } else if (
    repository &&
    repository.toLowerCase() !== expectedRepository.toLowerCase()
  ) {
    addFailure(
      failures,
      `Repository "${repository}" does not match expected "${expectedRepository}".`,
    );
  }

  validateNumericId("GITHUB_REPOSITORY_OWNER_ID", env.GITHUB_REPOSITORY_OWNER_ID, failures);
  validateNumericId("GITHUB_REPOSITORY_ID", env.GITHUB_REPOSITORY_ID, failures);
  validateNumericId("PAYRAIL_OWNER_ID", env.EXPECTED_OWNER_ID, failures);
  validateNumericId("PAYRAIL_REPOSITORY_ID", env.EXPECTED_REPOSITORY_ID, failures);

  if (
    env.GITHUB_REPOSITORY_OWNER_ID &&
    env.EXPECTED_OWNER_ID &&
    env.GITHUB_REPOSITORY_OWNER_ID !== env.EXPECTED_OWNER_ID
  ) {
    addFailure(failures, "Immutable repository owner ID does not match PAYRAIL_OWNER_ID.");
  }
  if (
    env.GITHUB_REPOSITORY_ID &&
    env.EXPECTED_REPOSITORY_ID &&
    env.GITHUB_REPOSITORY_ID !== env.EXPECTED_REPOSITORY_ID
  ) {
    addFailure(failures, "Immutable repository ID does not match PAYRAIL_REPOSITORY_ID.");
  }

  const actor = env.GITHUB_ACTOR ?? "";
  const allowedActors = (env.ALLOWED_DEPLOY_ACTORS ?? "")
    .split(",")
    .map((value) => value.trim())
    .filter(Boolean);
  if (!actor) addFailure(failures, "GITHUB_ACTOR is required.");
  if (allowedActors.length === 0) {
    addFailure(
      failures,
      "Repository variable PAYRAIL_DEPLOY_ACTORS must contain at least one actor.",
    );
  } else if (actor && !allowedActors.some((value) => value.toLowerCase() === actor.toLowerCase())) {
    addFailure(failures, `Actor "${actor}" is not in PAYRAIL_DEPLOY_ACTORS.`);
  }

  if ((env.AWS_REGION ?? "") !== REQUIRED_REGION) {
    addFailure(
      failures,
      `AWS region must be ${REQUIRED_REGION}, got "${env.AWS_REGION || "(empty)"}".`,
    );
  }

  const expectedAccountId = env.EXPECTED_AWS_ACCOUNT_ID ?? "";
  if (!/^\d{12}$/.test(expectedAccountId)) {
    addFailure(failures, "AWS_ACCOUNT_ID must be a 12-digit AWS account ID.");
  }

  const expectedDbName = env.EXPECTED_DB_NAME ?? "";
  if (!expectedDbName) {
    addFailure(failures, "Environment variable DB_NAME is required to identify the target database.");
  }

  for (const [variable, roleKind] of [
    ["EXPECTED_API_LAMBDA_ROLE_ARN", "api"],
    ["EXPECTED_WORKER_LAMBDA_ROLE_ARN", "worker"],
  ]) {
    const roleArn = env[variable] ?? "";
    const expectedRoleName = expectedStage
      ? `payrail-${roleKind}-execution-${expectedStage.environment}`
      : "";
    if (!roleArn) {
      addFailure(
        failures,
        `Environment variable ${variable.replace("EXPECTED_", "PAYRAIL_")} is required before SST can pass the Lambda role.`,
      );
    } else if (
      expectedRoleName &&
      !new RegExp(`^arn:aws:iam::\\d{12}:role/${expectedRoleName}$`).test(roleArn)
    ) {
      addFailure(failures, `${variable} must be the ${expectedRoleName} role for this stage.`);
    }
  }

  let pooledHost = null;
  let migrationHost = null;
  if (checkDatabase) {
    pooledHost = validateDatabaseUrl("DATABASE_URL", env.DATABASE_URL, expectedDbName, failures);
    migrationHost = validateDatabaseUrl(
      "DATABASE_URL_DIRECT",
      env.DATABASE_URL_DIRECT,
      expectedDbName,
      failures,
    );
  }

  return { ok: failures.length === 0, failures, pooledHost, migrationHost };
}

export function formatValidationFailures(failures) {
  return [`Deployment configuration is invalid:`, ...failures.map((failure) => `- ${failure}`)].join(
    "\n",
  );
}

function isDirectExecution() {
  const entry = process.argv[1];
  return Boolean(entry) && resolve(entry) === fileURLToPath(import.meta.url);
}

if (isDirectExecution()) {
  const contextOnly = process.argv.includes("--context-only");
  const result = validateDeployContext(process.env, { checkDatabase: !contextOnly });
  if (!result.ok) {
    console.error(formatValidationFailures(result.failures));
    process.exit(1);
  }

  console.log(
    `Verified ${process.env.STAGE} -> ${process.env.ENVIRONMENT} (${process.env.GITHUB_REF}) in ${process.env.GITHUB_REPOSITORY} by ${process.env.GITHUB_ACTOR} via ${process.env.EVENT_NAME}; region ${REQUIRED_REGION}.`,
  );
  if (result.pooledHost) {
    console.log(`Pooled host: ${result.pooledHost}; migration host: ${result.migrationHost}.`);
  }
}
