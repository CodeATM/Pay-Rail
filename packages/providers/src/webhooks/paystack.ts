import { createHmac } from "node:crypto";
import {
  WEBHOOK_TIMESTAMP_TOLERANCE_SECONDS,
  type NormalizeWebhookInput,
  type NormalizedWebhookEvent,
  type WebhookIdentity,
  type WebhookIdentityInput,
  type WebhookVerificationInput,
  type WebhookVerificationResult,
} from "./types";
import {
  asRecord,
  dedupeKeyFor,
  firstIdentifier,
  identityFrom,
  readAmount,
  readDate,
  readString,
  timingSafeHexEqual,
} from "./common";

const MODERN_HEADER = "paystack-signature";
const LEGACY_HEADER = "x-paystack-signature";
const HEX_SHA512 = /^[0-9a-f]{128}$/i;

/**
 * Paystack's current header is `t=<unix seconds>,v1=<kid>:<hex>` and may carry
 * several v1 signatures during secret rotation. The legacy header is an
 * untimestamped HMAC of the raw body using the API secret key.
 */
export function verifyPaystackWebhookSignature(
  input: WebhookVerificationInput,
  credentials: { secretKey: string; webhookSecret?: string },
): WebhookVerificationResult {
  // Policy (needs confirmation against current Paystack docs): the modern
  // timestamped header is used only when a signing secret is stored, and its
  // presence is decisive for those connections. An invalid modern header can
  // never downgrade to the untimestamped legacy header.
  //
  // Connections without a stored signing secret have no key to verify a modern
  // signature, so any modern header is ignored. Verification proceeds through
  // the legacy secret-key HMAC when that header is present.
  const secret = credentials.webhookSecret?.trim();
  const modernHeader = secret ? readHeader(input.headers, MODERN_HEADER) : undefined;
  if (modernHeader !== undefined && secret) {
    return verifyModernSignature(input, modernHeader, secret);
  }

  const legacyHeader = readHeader(input.headers, LEGACY_HEADER);
  if (legacyHeader !== undefined) {
    if (secret) {
      return { valid: false, reason: "modern_header_required" };
    }
    const secretKey = credentials.secretKey?.trim();
    if (!secretKey) return { valid: false, reason: "missing_secret" };
    if (!HEX_SHA512.test(legacyHeader)) return { valid: false, reason: "malformed_header" };
    const expected = createHmac("sha512", secretKey).update(input.rawBody).digest();
    return timingSafeHexEqual(expected, legacyHeader)
      ? { valid: true }
      : { valid: false, reason: "invalid_signature" };
  }

  return { valid: false, reason: "missing_header" };
}

function readHeader(
  headers: Readonly<Record<string, string | undefined>>,
  name: string,
): string | undefined {
  for (const [key, value] of Object.entries(headers)) {
    if (key.toLowerCase() === name) return value;
  }
  return undefined;
}

function verifyModernSignature(
  input: WebhookVerificationInput,
  header: string,
  secret: string,
): WebhookVerificationResult {
  const parts = header.split(",").map((part) => part.trim());
  let timestampText: string | undefined;
  const signatures: string[] = [];

  for (const part of parts) {
    const separator = part.indexOf("=");
    if (separator < 0) continue;
    const key = part.slice(0, separator).trim();
    const value = part.slice(separator + 1).trim();
    if (key === "t") {
      if (timestampText !== undefined) return { valid: false, reason: "malformed_header" };
      timestampText = value;
    } else if (key === "v1") {
      const colon = value.indexOf(":");
      if (colon < 0) return { valid: false, reason: "malformed_header" };
      const keyId = value.slice(0, colon);
      const signature = value.slice(colon + 1);
      if (!/^whk_[A-Za-z0-9_-]+$/.test(keyId) || !HEX_SHA512.test(signature)) {
        return { valid: false, reason: "malformed_header" };
      }
      signatures.push(signature);
    }
  }

  if (
    timestampText === undefined ||
    !/^\d+$/.test(timestampText) ||
    signatures.length === 0
  ) {
    return { valid: false, reason: "malformed_header" };
  }

  const timestamp = Number(timestampText);
  if (!Number.isSafeInteger(timestamp)) return { valid: false, reason: "malformed_header" };

  const now = input.nowSeconds ?? Math.floor(Date.now() / 1000);
  const difference = now - timestamp;
  if (difference > WEBHOOK_TIMESTAMP_TOLERANCE_SECONDS) {
    return { valid: false, reason: "expired_timestamp" };
  }
  if (difference < -WEBHOOK_TIMESTAMP_TOLERANCE_SECONDS) {
    return { valid: false, reason: "future_timestamp" };
  }

  const expected = createHmac("sha512", secret)
    .update(`${timestamp}.`)
    .update(input.rawBody)
    .digest();

  for (const signature of signatures) {
    if (timingSafeHexEqual(expected, signature)) return { valid: true };
  }
  return { valid: false, reason: "invalid_signature" };
}

export function extractPaystackWebhookIdentity(input: WebhookIdentityInput): WebhookIdentity {
  const eventType = readString(input.payload.event) ?? "unknown";
  const data = asRecord(input.payload.data);

  // Refund IDs are not charge transaction IDs. Never use data.transaction.id.
  const resourceId = eventType.startsWith("refund.")
    ? firstIdentifier(data, ["id", "reference", "refund_id", "ref"])
    : firstIdentifier(data, [
        "id",
        "reference",
        "code",
        "transfer_id",
        "dispute_id",
        "subscription_id",
      ]);

  return identityFrom(input, eventType, resourceId);
}

const KNOWN_EVENTS = new Set([
  "charge.dispute.create",
  "charge.dispute.remind",
  "charge.dispute.resolve",
  "charge.success",
  "customeridentification.failed",
  "customeridentification.success",
  "dedicatedaccount.assign.failed",
  "dedicatedaccount.assign.success",
  "invoice.create",
  "invoice.payment_failed",
  "invoice.update",
  "paymentrequest.pending",
  "paymentrequest.success",
  "refund.failed",
  "refund.pending",
  "refund.processed",
  "refund.processing",
  "subscription.create",
  "subscription.disable",
  "subscription.expiring_cards",
  "subscription.not_renew",
  "transfer.failed",
  "transfer.success",
  "transfer.reversed",
]);

function classify(eventType: string): NormalizedWebhookEvent["category"] {
  if (eventType === "charge.success") return "payment.succeeded";
  if (eventType === "charge.failed" || eventType === "invoice.payment_failed") {
    return "payment.failed";
  }
  if (eventType.startsWith("refund.")) return "refund";
  if (KNOWN_EVENTS.has(eventType)) return "other";
  return "unclassified";
}

export function normalizePaystackEvent(input: NormalizeWebhookInput): NormalizedWebhookEvent {
  const data = asRecord(input.payload.data);
  const transaction = asRecord(data?.transaction);
  const { identity } = input;

  return {
    eventId: input.eventId,
    businessId: input.businessId,
    connectionId: input.connectionId,
    provider: "paystack",
    environment: input.environment,
    eventType: identity.eventType,
    category: classify(identity.eventType),
    providerEventId: identity.providerEventId,
    transactionReference:
      firstIdentifier(data, ["reference", "tx_ref"]) ??
      firstIdentifier(transaction, ["reference"]),
    amount: readAmount(data?.amount),
    currency: readString(data?.currency),
    occurredAt:
      readDate(input.payload.created_at) ?? readDate(data?.created_at) ?? readDate(data?.paidAt),
    receivedAt: input.receivedAt,
    payload: input.payload,
  };
}

/** Kept for direct reuse by dedupe-sensitive callers and tests. */
export function paystackDedupeKey(identity: WebhookIdentity, rawBody: Buffer): string {
  return dedupeKeyFor(identity, rawBody);
}
