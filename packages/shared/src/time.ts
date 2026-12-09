/** Current time as a UTC instant. */
export function nowUtc(): Date {
  return new Date();
}

/** @deprecated Use nowUtc(). */
export const now = nowUtc;

/** Format an instant as a UTC ISO-8601 string (e.g. 2026-11-19T12:34:56.789Z). */
export function toUtcIso(value: Date): string {
  return value.toISOString();
}

/** @deprecated Use toUtcIso(). */
export const toIso = toUtcIso;

export function toUnixSeconds(value: Date): number {
  return Math.floor(value.getTime() / 1000);
}

export function fromUnixSecondsUtc(seconds: number): Date {
  if (!Number.isInteger(seconds)) {
    throw new TypeError("Unix seconds must be an integer.");
  }
  return new Date(seconds * 1000);
}

/** Parse an ISO-8601 timestamp into a UTC instant. */
export function parseUtcIso(value: string): Date {
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) {
    throw new TypeError(`Invalid UTC ISO timestamp: ${value}`);
  }
  return date;
}
