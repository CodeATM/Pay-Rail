import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { config as loadDotEnv } from "dotenv";
import { assertSafeTestDbUrl } from "../packages/database/src/test-db-guard";

const REPO_ROOT = fileURLToPath(new URL("../", import.meta.url));

/**
 * Loads only the two repo-root test env files. The repository `.env` and every
 * other env file are never read. Later files override earlier ones and any
 * pre-existing DATABASE_URL, then the final value is guarded.
 */
export function loadTestOnlyEnv(): void {
  loadDotEnv({
    path: join(REPO_ROOT, ".env.test"),
    override: true,
    quiet: true,
  });
  loadDotEnv({
    path: join(REPO_ROOT, ".env.test.local"),
    override: true,
    quiet: true,
  });
  assertSafeTestDbUrl(process.env.DATABASE_URL ?? "");
}
