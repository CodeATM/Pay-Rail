import { fileURLToPath } from "node:url";
import { readdir, rm, writeFile } from "node:fs/promises";
import { resolve } from "node:path";
import { loadEnv, loadEnvFile, requireDatabaseUrl } from "@payrail/config";
import { createPool } from "./client";

const CONFIRM_VALUE = "YES_RESET_EVERYTHING";

function redactDatabaseUrl(urlString: string): Record<string, string | boolean> {
  const url = new URL(urlString);
  return {
    user: url.username || "(none)",
    host: url.hostname,
    port: url.port || "(default)",
    database: url.pathname || "(none)",
    sslmode: url.searchParams.get("sslmode") ?? "(none)",
    passwordSet: Boolean(url.password),
  };
}

function hasFlag(flag: string): boolean {
  return process.argv.includes(flag);
}

async function clearMigrationFiles(): Promise<void> {
  const migrationsDir = fileURLToPath(new URL("./migrations", import.meta.url));
  const metaDir = resolve(migrationsDir, "meta");
  const entries = await readdir(migrationsDir, { withFileTypes: true });

  for (const entry of entries) {
    if (entry.isFile() && entry.name.endsWith(".sql")) {
      await rm(resolve(migrationsDir, entry.name), { force: true });
    }
  }

  const metaEntries = await readdir(metaDir, { withFileTypes: true }).catch(() => []);
  for (const entry of metaEntries) {
    if (!entry.isFile()) continue;
    if (entry.name === "_journal.json") continue;
    if (entry.name.endsWith(".json")) {
      await rm(resolve(metaDir, entry.name), { force: true });
    }
  }

  const emptyJournal = {
    version: "7",
    dialect: "postgresql",
    entries: [],
  };
  await writeFile(resolve(metaDir, "_journal.json"), `${JSON.stringify(emptyJournal, null, 2)}\n`, "utf8");
}

async function resetDatabase(databaseUrl: string): Promise<void> {
  const pool = createPool(databaseUrl);
  try {
    await pool.query("DROP SCHEMA IF EXISTS drizzle CASCADE;");
    await pool.query("DROP SCHEMA IF EXISTS public CASCADE;");
    await pool.query("CREATE SCHEMA public;");
    await pool.query("GRANT ALL ON SCHEMA public TO public;");
  } finally {
    await pool.end();
  }
}

async function main(): Promise<void> {
  loadEnvFile();
  const env = loadEnv();
  const databaseUrl = requireDatabaseUrl(env);
  const confirm = process.env.CONFIRM_DB_RESET;
  const clearFiles = hasFlag("--clear-migrations");

  console.error("DANGEROUS OPERATION: database reset");
  console.error("Target (redacted):", redactDatabaseUrl(databaseUrl));
  console.error("Clear migration files:", clearFiles);

  if (confirm !== CONFIRM_VALUE) {
    console.error(
      `Refusing to run. Set CONFIRM_DB_RESET=${CONFIRM_VALUE} to explicitly confirm this destructive reset.`,
    );
    process.exit(1);
  }

  await resetDatabase(databaseUrl);
  console.info("Database schemas reset: dropped/recreated public and dropped drizzle.");

  if (clearFiles) {
    await clearMigrationFiles();
    console.info("Migration files cleared and Drizzle journal reset.");
  }
}

main().catch((error) => {
  console.error("Database reset failed:", error);
  process.exit(1);
});
