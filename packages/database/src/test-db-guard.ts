/** Reason codes only. Messages never echo URLs, hosts, users, passwords or database names. */
export const TEST_DB_URL_ERROR = {
  INVALID_URL: "INVALID_URL",
  UNSUPPORTED_PROTOCOL: "UNSUPPORTED_PROTOCOL",
  HOST_NOT_ALLOWED: "HOST_NOT_ALLOWED",
  INVALID_DATABASE_NAME: "INVALID_DATABASE_NAME",
  DATABASE_NAME_NOT_TEST: "DATABASE_NAME_NOT_TEST",
} as const;

export type TestDbUrlErrorCode =
  (typeof TEST_DB_URL_ERROR)[keyof typeof TEST_DB_URL_ERROR];

const DEFAULT_HOSTS = new Set(["localhost", "127.0.0.1", "::1", "testing_db"]);

function normalizeHost(value: string): string {
  return value.trim().toLowerCase().replace(/^\[/, "").replace(/\]$/, "");
}

/**
 * Hard gate for every disposable test database connection. There is no override
 * flag and no bypass environment variable. The optional `env` argument exists
 * only so unit tests can exercise the CI exception without mutating globals.
 */
export function assertSafeTestDbUrl(
  url: string,
  env: NodeJS.ProcessEnv = process.env,
): void {
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    throw new Error(TEST_DB_URL_ERROR.INVALID_URL);
  }

  if (parsed.protocol !== "postgres:" && parsed.protocol !== "postgresql:") {
    throw new Error(TEST_DB_URL_ERROR.UNSUPPORTED_PROTOCOL);
  }

  const host = normalizeHost(parsed.hostname);
  const ciHost =
    env.CI === "true" ? normalizeHost(env.TEST_DB_ALLOWED_HOST ?? "") : "";
  const ciAllowed = ciHost.length > 0 && host === ciHost;
  if (!DEFAULT_HOSTS.has(host) && !ciAllowed) {
    throw new Error(TEST_DB_URL_ERROR.HOST_NOT_ALLOWED);
  }

  let databaseName: string;
  try {
    databaseName = decodeURIComponent(parsed.pathname.replace(/^\//, ""));
  } catch {
    throw new Error(TEST_DB_URL_ERROR.INVALID_DATABASE_NAME);
  }
  if (!databaseName.endsWith("_test")) {
    throw new Error(TEST_DB_URL_ERROR.DATABASE_NAME_NOT_TEST);
  }
}
