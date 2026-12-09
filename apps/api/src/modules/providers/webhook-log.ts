import { createHash } from "node:crypto";
import { logStructured } from "../../logging/structured-log";

export type WebhookLogOutcome =
  | "accepted"
  | "duplicate"
  | "rejected"
  | "normalization_failed"
  | "infrastructure_error";

export interface WebhookLogContext {
  outcome: WebhookLogOutcome;
  provider: string;
  environment: string;
  requestId: string;
  /** Internal ID only; a webhook public ID is a capability token. */
  connectionId?: string;
  /** Hashed internally. Never written to a log line verbatim. */
  publicId?: string;
  dedupeKey?: string;
  reason?: string;
  errorClass?: string;
  eventId?: string;
  eventPublicId?: string;
  eventType?: string;
  category?: string;
}

export function publicIdFingerprint(publicId: string): string {
  return createHash("sha256").update(publicId).digest("hex").slice(0, 12);
}

/**
 * Webhook log fields are allow-listed here. Callers cannot accidentally pass a
 * raw payload, signature header, decrypted credential or customer field into a
 * log line.
 */
export function logWebhook(
  level: "info" | "warn" | "error",
  event: string,
  context: WebhookLogContext,
): void {
  const fields: Record<string, unknown> = {
    outcome: context.outcome,
    provider: context.provider,
    environment: context.environment,
    requestId: context.requestId,
  };

  if (context.connectionId) fields.connectionId = context.connectionId;
  if (context.publicId) fields.publicIdFingerprint = publicIdFingerprint(context.publicId);
  if (context.dedupeKey) fields.dedupeKey = context.dedupeKey;
  if (context.reason) fields.reason = context.reason;
  if (context.errorClass) fields.errorClass = context.errorClass;
  if (context.eventId) fields.eventId = context.eventId;
  if (context.eventPublicId) fields.eventPublicId = context.eventPublicId;
  if (context.eventType) fields.eventType = context.eventType;
  if (context.category) fields.category = context.category;

  logStructured(level, event, fields);
}
