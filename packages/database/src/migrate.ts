import { fileURLToPath } from "node:url";
import { loadEnvFile, loadEnv, requireDatabaseUrl } from "@payrail/config";
import { migrate } from "drizzle-orm/node-postgres/migrator";
import { createDb, createPool } from "./client";

loadEnvFile();

const env = loadEnv();
const pool = createPool(requireDatabaseUrl(env));
const db = createDb(pool);
const migrationsFolder = fileURLToPath(new URL("./migrations", import.meta.url));

try {
  await migrate(db, { migrationsFolder });
  console.info("Database migrations applied successfully.");
} catch (error) {
  console.error("Database migration failed:", error);
  process.exitCode = 1;
} finally {
  await pool.end();
}
