import { drizzle, type NodePgDatabase, type NodePgQueryResultHKT } from "drizzle-orm/node-postgres";
import { Pool } from "pg";
import type { PgTransaction } from "drizzle-orm/pg-core";
import type { ExtractTablesWithRelations } from "drizzle-orm";
import * as schema from "./schema/index";
import { assertSafeTestDbUrl } from "./test-db-guard";

export const TEST_PROVIDER_ERROR = {
  ENVIRONMENT_MISMATCH: "TEST_ENVIRONMENT_MISMATCH",
  DATABASE_URL_REQUIRED: "DATABASE_URL_REQUIRED",
} as const;

export type Database = NodePgDatabase<typeof schema>;
export type Db =
  | Database
  | PgTransaction<NodePgQueryResultHKT, typeof schema, ExtractTablesWithRelations<typeof schema>>;

const LOCAL_HOSTS = new Set(["localhost", "127.0.0.1", "::1"]);
const VERIFIED_TLS_MODES = new Set(["require", "verify-ca", "verify-full"]);

/**
 * Parse and normalize a connection string without ever emitting it in an error.
 * `pg` merges query parameters over explicit config, so `sslmode` is removed
 * and replaced with an explicit Node TLS config that verifies the certificate
 * and hostname.
 */
export function createPoolConfig(
  connectionString: string,
  options: { max?: number } = {},
): NonNullable<ConstructorParameters<typeof Pool>[0]> {
  const url = new URL(connectionString);
  const isLocal = LOCAL_HOSTS.has(url.hostname);
  const sslMode = url.searchParams.get("sslmode")?.toLowerCase();

  if (!isLocal && sslMode && !VERIFIED_TLS_MODES.has(sslMode)) {
    throw new Error("Remote database connections must use a verified PostgreSQL TLS mode.");
  }

  // Prevent pg from overriding an explicit verified TLS config with a weaker
  // connection-string mode. Channel binding is not needed with hostname verification.
  url.searchParams.delete("sslmode");
  url.searchParams.delete("sslrootcert");
  url.searchParams.delete("sslcert");
  url.searchParams.delete("sslkey");

  return {
    connectionString: url.toString(),
    max: options.max ?? (isLocal ? 10 : 1),
    ssl: isLocal ? undefined : { rejectUnauthorized: true },
    connectionTimeoutMillis: 5_000,
    // Drop idle connections before serverless/NAT/Neon infrastructure does.
    idleTimeoutMillis: 10_000,
    allowExitOnIdle: true,
  };
}

/**
 * Provider choke point. In test mode the supplied value (which may come from an
 * SST Resource or linked secret) is ignored: only process.env.DATABASE_URL is
 * used, and it is guarded before any pool is created.
 */
export function resolveDatabaseUrl(
  connectionString: string,
  env: NodeJS.ProcessEnv = process.env,
): string {
  const isTest =
    env.ENVIRONMENT === "test" || env.NODE_ENV === "test" || Boolean(env.VITEST);
  if (!isTest) return connectionString;

  if (env.VITEST && env.ENVIRONMENT !== "test") {
    throw new Error(TEST_PROVIDER_ERROR.ENVIRONMENT_MISMATCH);
  }
  const testUrl = env.DATABASE_URL;
  if (!testUrl) {
    throw new Error(TEST_PROVIDER_ERROR.DATABASE_URL_REQUIRED);
  }
  assertSafeTestDbUrl(testUrl, env);
  return testUrl;
}

export function createPool(
  connectionString: string,
  options: { max?: number } = {},
  env: NodeJS.ProcessEnv = process.env,
): Pool {
  const pool = new Pool(createPoolConfig(resolveDatabaseUrl(connectionString, env), options));
  // Prevent idle-client connection drops from becoming unhandled 'error' events
  // that crash the process in long-lived Lambda/container workers.
  pool.on("error", (error) => {
    console.error("database_pool_idle_client_error", {
      message: error.message,
    });
  });
  return pool;
}

export function createDb(pool: Pool): Database {
  return drizzle(pool, { schema });
}

let singleton: { db: Database; pool: Pool } | undefined;

export function getDb(connectionString: string): Database {
  if (!singleton) {
    const pool = createPool(connectionString);
    singleton = { db: createDb(pool), pool };
  }
  return singleton.db;
}

export async function closeDb(): Promise<void> {
  await singleton?.pool.end();
  singleton = undefined;
}
