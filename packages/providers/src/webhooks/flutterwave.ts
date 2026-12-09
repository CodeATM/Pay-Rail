import { createHmac } from "node:crypto";
import {
  type NormalizeWebhookInput,
  type NormalizedWebhookEvent,
  type WebhookIdentity,
  type WebhookIdentityInput,
  type WebhookVerificationInput,
  type WebhookVerificationResult,
} from "./types";
import {
  asRecord,
  firstIdentifier,
  identityFrom,
  readDate,
  readIdentifier,
  readString,
  timingSafeBase64Equal,
  timingSafeStringEqual,
} from "./common";

const V4_HEADER = "flutterwave-signature";
const VERIFICATION_HEADER = "verif-hash";
const MAX_HEADER_LENGTH = 1024;

function readHeader(
  headers: Readonly<Record<string, string | undefined>>,
  name: string,
): string | undefined {
  for (const [key, value] of Object.entries(headers)) {
    if (key.toLowerCase() === name) return value;
  }
  return undefined;
}

/**
 * Policy (needs confirmation against current Flutterwave docs): the v4 header,
 * when present, is decisive. It is an HMAC-SHA256 of the exact raw body keyed
 * with the stored secret hash and encoded as base64. A failed v4 check can
 * never fall back to `verif-hash`.
 *
 * `verif-hash` is a static shared secret: it authenticates the sender, not the
 * body, and has no replay protection. Payment status must be confirmed with the
 * provider API before value is acted on (planned for later milestones).
 */
export function verifyFlutterwaveWebhookSignature(
  input: WebhookVerificationInput,
  credentials: { secretKey: string; webhookSecret?: string },
): WebhookVerificationResult {
  const secret = credentials.webhookSecret?.trim();
  if (!secret) return { valid: false, reason: "missing_secret" };

  const v4Header = readHeader(input.headers, V4_HEADER);
  if (v4Header !== undefined) {
    if (v4Header.length === 0 || v4Header.length > MAX_HEADER_LENGTH) {
      return { valid: false, reason: "malformed_header" };
    }
    const expected = createHmac("sha256", secret).update(input.rawBody).digest();
    return timingSafeBase64Equal(expected, v4Header)
      ? { valid: true }
      : { valid: false, reason: "invalid_signature" };
  }

  const supplied = readHeader(input.headers, VERIFICATION_HEADER);
  if (supplied === undefined || supplied.length === 0) {
    return { valid: false, reason: "missing_header" };
  }
  if (supplied.length > MAX_HEADER_LENGTH) {
    return { valid: false, reason: "malformed_header" };
  }

  return timingSafeStringEqual(secret, supplied)
    ? { valid: true }
    : { valid: false, reason: "invalid_signature" };
}

export function extractFlutterwaveWebhookIdentity(
  input: WebhookIdentityInput,
): WebhookIdentity {
  const data = asRecord(input.payload.data);
  let eventType = readString(input.payload.event) ?? "unknown";
  // Flutterwave refund notifications use a flat documented payload with no event.
  if (eventType === "unknown" && input.payload.AmountRefunded !== undefined) {
    eventType = "refund";
  }

  const resourceId =
    eventType === "refund"
      ? readIdentifier(input.payload.id) ?? firstIdentifier(data, ["id", "reference", "tx_ref"])
      : firstIdentifier(data, ["id", "reference", "tx_ref"]) ??
        firstIdentifier(input.payload, ["id", "reference"]);

  // Flutterwave reuses `charge.completed` for failed, pending and successful
  // states. Without the status in the key, a later state change for the same
  // transaction is indistinguishable from a retry of the first notification.
  // Bounded so an untrusted payload cannot produce an unbounded key.
  const dedupeStatus =
    eventType === "charge.completed"
      ? readString(data?.status)?.toLowerCase().slice(0, 64)
      : undefined;

  return identityFrom(input, eventType, resourceId, dedupeStatus);
}

const KNOWN_EVENTS = new Set([
  "charge.completed",
  "transfer.completed",
  "subscription.cancelled",
  "bvn.completed",
  "singlebillpayment.status",
]);

function classify(eventType: string, data: Record<string, unknown> | null): NormalizedWebhookEvent["category"] {
  if (eventType === "refund") return "refund";
  if (eventType === "charge.completed") {
    const status = readString(data?.status)?.toLowerCase();
    if (status === "successful") return "payment.succeeded";
    if (status === "failed") return "payment.failed";
    return "other";
  }
  if (KNOWN_EVENTS.has(eventType)) return "other";
  return "unclassified";
}

export function normalizeFlutterwaveEvent(input: NormalizeWebhookInput): NormalizedWebhookEvent {
  const data = asRecord(input.payload.data);
  const { identity } = input;

  return {
    eventId: input.eventId,
    businessId: input.businessId,
    connectionId: input.connectionId,
    provider: "flutterwave",
    environment: input.environment,
    eventType: identity.eventType,
    category: classify(identity.eventType, data),
    providerEventId: identity.providerEventId,
    transactionReference:
      firstIdentifier(data, ["tx_ref", "reference"]) ?? readString(input.payload.FlwRef),
    // Amount normalization is deferred to M5: the provider unit is unconfirmed
    // and nothing in M4 consumes this value. Exact raw body bytes are stored.
    amount: null,
    currency: readString(data?.currency),
    occurredAt: readDate(data?.created_at) ?? readDate(input.payload.createdAt),
    receivedAt: input.receivedAt,
    payload: input.payload,
  };
}
