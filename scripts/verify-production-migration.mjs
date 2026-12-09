/**
 * Fail-closed gate for the explicit production migration workflow.
 *
 * This validates operator attestations and deployment context. It does not call
 * Neon: the operator must create and verify the snapshot in the Neon console
 * before supplying its ID and the boolean attestation.
 */
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";

const SNAPSHOT_ID = /^[A-Za-z0-9][A-Za-z0-9._:-]{7,128}$/;

export function verifyProductionMigration(env = process.env) {
  const failures = [];

  if ((env.CONFIRM_MIGRATION ?? "") !== "MIGRATE PRODUCTION") {
    failures.push("CONFIRM_MIGRATION must be exactly 'MIGRATE PRODUCTION'.");
  }
  if ((env.STAGE ?? "") !== "production") {
    failures.push("Production migrations require STAGE=production.");
  }
  if ((env.ENVIRONMENT ?? "") !== "production") {
    failures.push("Production migrations require ENVIRONMENT=production.");
  }
  if ((env.GITHUB_REF ?? "") !== "refs/heads/main") {
    failures.push("Production migrations require refs/heads/main.");
  }
  if ((env.GITHUB_REF_TYPE ?? "") !== "branch") {
    failures.push("Production migrations require a branch ref.");
  }
  if ((env.EVENT_NAME ?? "") !== "workflow_dispatch") {
    failures.push("Production migrations require workflow_dispatch. Push events are not allowed.");
  }
  if ((env.BACKUP_VERIFIED ?? "") !== "true") {
    failures.push("BACKUP_VERIFIED must be true after checking the Neon snapshot.");
  }

  const snapshotId = (env.BACKUP_SNAPSHOT_ID ?? "").trim();
  if (!SNAPSHOT_ID.test(snapshotId)) {
    failures.push("BACKUP_SNAPSHOT_ID must be a non-empty operator-supplied Neon snapshot ID.");
  }

  return { ok: failures.length === 0, failures };
}

function isDirectExecution() {
  const entry = process.argv[1];
  return Boolean(entry) && resolve(entry) === fileURLToPath(import.meta.url);
}

if (isDirectExecution()) {
  const result = verifyProductionMigration();
  if (!result.ok) {
    console.error("Production migration gate failed:");
    for (const failure of result.failures) console.error(`- ${failure}`);
    process.exit(1);
  }
  console.log("Production migration approval and backup attestation verified.");
}
