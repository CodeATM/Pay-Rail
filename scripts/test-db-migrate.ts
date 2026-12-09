import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { migrate } from "drizzle-orm/node-postgres/migrator";
import { createDb, createPool } from "@payrail/database";
import { assertSafeTestDbUrl } from "../packages/database/src/test-db-guard";
import { loadTestOnlyEnv } from "./load-test-env";

const MIGRATIONS_FOLDER = fileURLToPath(
  new URL("../packages/database/src/migrations", import.meta.url),
);

export async function migrateTestDb(): Promise<void> {
  loadTestOnlyEnv();
  assertSafeTestDbUrl(process.env.DATABASE_URL ?? "");
  const pool = createPool(process.env.DATABASE_URL ?? "");
  try {
    await migrate(createDb(pool), { migrationsFolder: MIGRATIONS_FOLDER });
  } finally {
    await pool.end();
  }
}

const invokedDirectly =
  process.argv[1] !== undefined &&
  resolve(process.argv[1]) === fileURLToPath(import.meta.url);

if (invokedDirectly) {
  await migrateTestDb();
}
