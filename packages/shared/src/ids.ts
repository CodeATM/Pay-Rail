import { randomInt } from "node:crypto";
import { ulid } from "ulid";

export const ID_PREFIXES = {
  business: "biz",
  user: "usr",
  apiKey: "key",
  providerAccount: "pacc",
  webhookEndpoint: "whe",
  transaction: "txn",
  event: "evt",
  deliveryAttempt: "att",
  outboxMessage: "out",
  reconciliationRun: "rec",
  reconciliationIssue: "iss",
  auditLog: "aud",
} as const;

export type IdKind = keyof typeof ID_PREFIXES;

/** Generate a time-sortable ULID (UTC-based timestamp component). */
export function createUlid(): string {
  return ulid();
}

export function createId(kind: IdKind): string {
  return `${ID_PREFIXES[kind]}_${createUlid()}`;
}

/** App-wide canonical ID generator (ULID). Internal database keys only. */
export function createAppId(): string {
  return createUlid();
}

export function isUlid(value: string): boolean {
  return /^[0-7][0-9A-HJKMNP-TV-Z]{25}$/i.test(value);
}

/**
 * Public identifiers are short, opaque handles for API exposure. They are not
 * time-sortable and must never be used as database keys or relationships.
 */
export const PUBLIC_ID_LENGTH = 7;
export const PUBLIC_ID_ALPHABET = "0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZ";

export function createPublicId(): string {
  let value = "";
  for (let i = 0; i < PUBLIC_ID_LENGTH; i += 1) {
    value += PUBLIC_ID_ALPHABET[randomInt(PUBLIC_ID_ALPHABET.length)];
  }
  return value;
}

export function isPublicId(value: string): boolean {
  return new RegExp(`^[A-Z0-9]{${PUBLIC_ID_LENGTH}}$`).test(value);
}

export function normalizePublicId(value: string): string {
  return value.trim().toUpperCase();
}
