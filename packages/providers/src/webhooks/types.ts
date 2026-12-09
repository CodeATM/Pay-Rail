import type { ProviderEnvironment, ProviderName } from "../types";

/** Paystack documents a five-minute tolerance for timestamped signatures. */
export const WEBHOOK_TIMESTAMP_TOLERANCE_SECONDS = 300;

export interface WebhookVerificationInput {
  /** Exact bytes received from the provider; never re-serialized JSON. */
  rawBody: Buffer;
  /** Lower-cased header names with single string values only. */
  headers: Readonly<Record<string, string | undefined>>;
  /** Unix seconds. Injected in tests for deterministic replay checks. */
  nowSeconds?: number;
}

export type WebhookVerificationFailure =
  | "missing_header"
  | "malformed_header"
  | "missing_secret"
  | "invalid_signature"
  | "modern_header_required"
  | "expired_timestamp"
  | "future_timestamp";

export type WebhookVerificationResult =
  | { valid: true }
  | { valid: false; reason: WebhookVerificationFailure };

export interface WebhookIdentityInput {
  payload: Record<string, unknown>;
  rawBody: Buffer;
}

export interface WebhookIdentity {
  /** Provider event name, or "unknown" when the payload omits it. */
  eventType: string;
  /** Event-specific resource identifier; null means use the raw-body hash. */
  resourceId: string | null;
  providerEventId: string | null;
  /**
   * Set only when a provider reuses one event type across status changes.
   * Included in the dedupe key so a later status is not dropped as a duplicate.
   */
  dedupeStatus?: string | null;
}

export type WebhookEventCategory =
  | "payment.succeeded"
  | "payment.failed"
  | "refund"
  | "other"
  | "unclassified";

export interface NormalizedWebhookEvent {
  eventId: string;
  businessId: string;
  connectionId: string;
  provider: ProviderName;
  environment: ProviderEnvironment;
  eventType: string;
  category: WebhookEventCategory;
  providerEventId: string | null;
  transactionReference: string | null;
  /** Integer minor units when the provider supplies an amount. */
  amount: number | null;
  currency: string | null;
  occurredAt: Date | null;
  receivedAt: Date;
  /** Original provider payload, including unknown fields. */
  payload: Record<string, unknown>;
}

export interface NormalizeWebhookInput extends WebhookIdentityInput {
  eventId: string;
  businessId: string;
  connectionId: string;
  environment: ProviderEnvironment;
  receivedAt: Date;
  identity: WebhookIdentity;
}

/** Implemented by Paystack and Flutterwave adapters; never by registry-only providers. */
export interface ProviderWebhookAdapter {
  provider: ProviderName;
  verifyWebhookSignature(
    input: WebhookVerificationInput,
    credentials: { secretKey: string; webhookSecret?: string },
  ): WebhookVerificationResult;
  extractWebhookIdentity(input: WebhookIdentityInput): WebhookIdentity;
  normalizeEvent(input: NormalizeWebhookInput): NormalizedWebhookEvent;
}
