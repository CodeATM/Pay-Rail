import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { createPool } from "@payrail/database";
import { assertSafeTestDbUrl } from "../packages/database/src/test-db-guard";
import { loadTestOnlyEnv } from "./load-test-env";

const MIGRATIONS_TABLE = "__drizzle_migrations";
const SAFE_IDENTIFIER = /^[A-Za-z_][A-Za-z0-9_]*$/;

export async function resetTestDb(): Promise<void> {
  loadTestOnlyEnv();
  assertSafeTestDbUrl(process.env.DATABASE_URL ?? "");
  const pool = createPool(process.env.DATABASE_URL ?? "");
  try {
    const result = await pool.query<{ tablename: string }>(
      "select tablename from pg_tables where schemaname = 'public' and tablename <> $1",
      [MIGRATIONS_TABLE],
    );
    const tables = result.rows
      .map((row) => row.tablename)
      .filter((name) => SAFE_IDENTIFIER.test(name));
    if (tables.length === 0) return;
    const list = tables.map((name) => `"${name}"`).join(", ");
    await pool.query(`truncate ${list} restart identity cascade`);
  } finally {
    await pool.end();
  }
}

const invokedDirectly =
  process.argv[1] !== undefined &&
  resolve(process.argv[1]) === fileURLToPath(import.meta.url);

if (invokedDirectly) {
  await resetTestDb();
}
