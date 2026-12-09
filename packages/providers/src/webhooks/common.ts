import { createHash, timingSafeEqual } from "node:crypto";
import type { WebhookIdentity, WebhookIdentityInput } from "./types";

export function asRecord(value: unknown): Record<string, unknown> | null {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

export function readString(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : null;
}

/** Provider IDs are often numbers; normalize them to stable strings. */
export function readIdentifier(value: unknown): string | null {
  if (typeof value === "string") return readString(value);
  if (typeof value === "number" && Number.isFinite(value)) return String(value);
  return null;
}

export function firstIdentifier(
  source: Record<string, unknown> | null,
  keys: readonly string[],
): string | null {
  if (!source) return null;
  for (const key of keys) {
    const value = readIdentifier(source[key]);
    if (value) return value;
  }
  return null;
}

export function readDate(value: unknown): Date | null {
  if (typeof value !== "string" && typeof value !== "number") return null;
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? null : date;
}

export function readAmount(value: unknown): number | null {
  if (typeof value === "number") return Number.isSafeInteger(value) ? value : null;
  if (typeof value === "string" && /^\d+$/.test(value.trim())) {
    const parsed = Number(value.trim());
    return Number.isSafeInteger(parsed) ? parsed : null;
  }
  return null;
}

export function rawBodyHash(rawBody: Buffer): string {
  return createHash("sha256").update(rawBody).digest("hex");
}

/**
 * The database constraint is scoped by connection. Event type is part of the
 * key so a charge and its refund remain distinct logical events. Providers
 * that reuse one event type across status changes also contribute a status
 * discriminator so a later state change is not silently discarded.
 */
export function dedupeKeyFor(identity: WebhookIdentity, rawBody: Buffer): string {
  const resource = identity.resourceId ?? `raw:${rawBodyHash(rawBody)}`;
  const status = identity.dedupeStatus;
  return status
    ? `${identity.eventType}:${resource}:status=${status}`
    : `${identity.eventType}:${resource}`;
}

export function identityFrom(
  input: WebhookIdentityInput,
  eventType: string,
  resourceId: string | null,
  dedupeStatus?: string | null,
): WebhookIdentity {
  return {
    eventType: eventType || "unknown",
    resourceId,
    providerEventId: resourceId,
    ...(dedupeStatus ? { dedupeStatus } : {}),
  };
}

export function timingSafeHexEqual(expected: Buffer, supplied: string): boolean {
  if (!/^[0-9a-fA-F]+$/.test(supplied) || supplied.length % 2 !== 0) return false;
  const candidate = Buffer.from(supplied, "hex");
  return expected.length === candidate.length && timingSafeEqual(expected, candidate);
}

export function timingSafeStringEqual(expected: string, supplied: string): boolean {
  const left = Buffer.from(expected, "utf8");
  const right = Buffer.from(supplied, "utf8");
  return left.length === right.length && timingSafeEqual(left, right);
}

export function timingSafeBase64Equal(expected: Buffer, supplied: string): boolean {
  if (!/^[A-Za-z0-9+/]+={0,2}$/.test(supplied)) return false;
  const candidate = Buffer.from(supplied, "base64");
  return expected.length === candidate.length && timingSafeEqual(expected, candidate);
}
