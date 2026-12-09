/**
 * Local deployment wrapper. It intentionally refuses unknown stages and asks
 * for an explicit confirmation before touching production.
 */
import { spawnSync } from "node:child_process";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";

export const LOCAL_STAGE_MAP = Object.freeze({
  dev: { environment: "development", branch: "dev" },
  staging: { environment: "staging", branch: "staging" },
  production: { environment: "production", branch: "main" },
});

const REQUIRED_REGION = "eu-north-1";
const PRODUCTION_CONFIRMATION = "DEPLOY PRODUCTION";

function isPostgresUrl(value) {
  try {
    const url = new URL(value);
    return (
      (url.protocol === "postgresql:" || url.protocol === "postgres:") &&
      Boolean(url.hostname) &&
      Boolean(url.pathname.slice(1))
    );
  } catch {
    return false;
  }
}

/**
 * @param {string | undefined} stage
 * @param {Record<string, string | undefined>} env
 * @param {{ dryRun?: boolean }} options
 */
export function planLocalDeploy(stage, env = process.env, options = {}) {
  const { dryRun = false } = options;
  const failures = [];
  const target = stage ? LOCAL_STAGE_MAP[stage] : undefined;

  if (!target) {
    failures.push(
      `Unsupported stage "${stage ?? ""}". Allowed: ${Object.keys(LOCAL_STAGE_MAP).join(", ")}.`,
    );
  }

  if (stage === "production" && env.CONFIRM_PRODUCTION !== PRODUCTION_CONFIRMATION) {
    failures.push(
      `Production requires CONFIRM_PRODUCTION="${PRODUCTION_CONFIRMATION}" in the environment.`,
    );
  }

  const pooledUrl = env.DATABASE_URL ?? "";
  const directUrl = env.DATABASE_URL_DIRECT ?? "";
  if (!dryRun) {
    if (!pooledUrl) failures.push("DATABASE_URL is required.");
    else if (!isPostgresUrl(pooledUrl)) failures.push("DATABASE_URL is not a PostgreSQL URL.");

    if (!directUrl) failures.push("DATABASE_URL_DIRECT is required.");
    else if (!isPostgresUrl(directUrl)) {
      failures.push("DATABASE_URL_DIRECT is not a PostgreSQL URL.");
    }
  }

  const npx = process.platform === "win32" ? "npx.cmd" : "npx";
  const npm = process.platform === "win32" ? "npm.cmd" : "npm";
  const node = process.execPath;
  const steps = target
    ? [
        {
          name: "Ensure SST secrets",
          command: node,
          args: ["scripts/setup-sst-secret.mjs", stage],
        },
        // Production schema changes use the approval-only migrate-prod.yml
        // workflow. This break-glass deploy path never auto-migrates production.
        ...(stage === "production"
          ? []
          : [
              {
                name: "Apply database migrations with the direct URL",
                command: npm,
                args: ["run", "db:migrate"],
                env: { DATABASE_URL: directUrl },
              },
            ]),
        {
          name: "Deploy SST stack",
          command: npx,
          args: ["sst", "deploy", "--stage", stage],
          env: {
            PAYRAIL_CORS_ORIGINS: env.PAYRAIL_CORS_ORIGINS ?? "",
            PAYRAIL_ALARM_SNS_TOPIC_ARN: env.PAYRAIL_ALARM_SNS_TOPIC_ARN ?? "",
          },
        },
      ]
    : [];

  return {
    ok: failures.length === 0,
    failures,
    stage,
    environment: target?.environment,
    region: REQUIRED_REGION,
    steps,
  };
}

function redactPlanValue(value) {
  if (typeof value !== "string") return String(value);
  return /^[a-z][a-z\d+.-]*:\/\/[^/\s:@]+:[^/\s@]+@/i.test(value) ? "[REDACTED_DATABASE_URL]" : value;
}

export function formatLocalDeployPlan(plan) {
  const lines = [
    `Stage: ${plan.stage ?? "(none)"}`,
    `GitHub environment reference: ${plan.environment ?? "(none)"}`,
    `Region: ${plan.region}`,
    "Steps:",
    ...plan.steps.map(
      (step) =>
        `- ${step.name}: ${[step.command, ...step.args].map(redactPlanValue).join(" ")}`,
    ),
  ];
  return lines.join("\n");
}

function isDirectExecution() {
  const entry = process.argv[1];
  return Boolean(entry) && resolve(entry) === fileURLToPath(import.meta.url);
}

if (isDirectExecution()) {
  const [stage, ...flags] = process.argv.slice(2);
  const dryRun = flags.includes("--dry-run");
  const plan = planLocalDeploy(stage, process.env, { dryRun });

  if (!plan.ok) {
    console.error("Local deployment plan is invalid:");
    for (const failure of plan.failures) console.error(`- ${failure}`);
    process.exit(1);
  }

  if (dryRun) {
    console.log(formatLocalDeployPlan(plan));
    process.exit(0);
  }

  for (const step of plan.steps) {
    console.log(`\n▶ ${step.name}`);
    const result = spawnSync(step.command, step.args, {
      stdio: "inherit",
      // Windows needs a shell to execute npm.cmd/npx.cmd shims.
      shell: process.platform === "win32",
      env: {
        ...process.env,
        AWS_REGION: REQUIRED_REGION,
        ...(step.env ?? {}),
      },
    });
    if (result.error) {
      console.error(result.error.message);
      process.exit(1);
    }
    if (result.status !== 0) {
      process.exit(result.status ?? 1);
    }
  }
}
