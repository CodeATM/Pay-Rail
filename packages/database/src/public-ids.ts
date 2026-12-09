import { createPublicId } from "@payrail/shared";

export const PUBLIC_ID_INSERT_ATTEMPTS = 8;

type PostgresError = Error & {
  code?: unknown;
  constraint?: unknown;
  detail?: unknown;
};

/** PostgreSQL unique constraint violation. */
export function isUniqueViolation(error: unknown): boolean {
  return (
    error instanceof Error &&
    "code" in error &&
    (error as PostgresError).code === "23505"
  );
}

/**
 * True only when the violation came from the named public-id constraint. Other
 * unique failures (for example a duplicate email) must not be retried.
 */
export function isPublicIdConflict(error: unknown, constraint: string): boolean {
  if (!isUniqueViolation(error)) return false;
  const actual = (error as PostgresError).constraint;
  const detail = (error as PostgresError).detail;
  return actual === constraint || String(detail ?? "").includes(constraint);
}

/**
 * Insert with collision retries. The database unique constraint is the final
 * authority; this helper only reacts to that constraint being violated.
 */
export async function insertWithPublicIdRetry<T>(
  constraint: string,
  insert: (publicId: string) => Promise<T>,
  options: {
    attempts?: number;
    generatePublicId?: () => string;
  } = {},
): Promise<T> {
  const attempts = options.attempts ?? PUBLIC_ID_INSERT_ATTEMPTS;
  const generate = options.generatePublicId ?? createPublicId;
  let lastError: unknown;

  for (let attempt = 0; attempt < attempts; attempt += 1) {
    try {
      return await insert(generate());
    } catch (error) {
      if (!isPublicIdConflict(error, constraint)) throw error;
      lastError = error;
    }
  }

  throw lastError ?? new Error("Public ID collision retry exhausted");
}
