import type { ProviderWebhookAdapter } from "./webhooks/types";

/** Provider names that PayRail recognizes in its registry. */
export const PROVIDER_NAMES = ["paystack", "flutterwave", "remita", "bachs"] as const;
export type ProviderName = (typeof PROVIDER_NAMES)[number];

/** Connection environments are immutable once a connection is created. */
export const PROVIDER_ENVIRONMENTS = ["test", "live"] as const;
export type ProviderEnvironment = (typeof PROVIDER_ENVIRONMENTS)[number];

export interface ProviderCredentialField {
  key: "secretKey" | "webhookSecret";
  label: string;
  required: boolean;
  description: string;
}

export interface ProviderDefinition {
  name: ProviderName;
  label: string;
  status: "available" | "registry_only";
  description: string;
  credentialFields: readonly ProviderCredentialField[];
  documentationUrl?: string;
  supportsConnectionValidation: boolean;
  supportsWebhooks: boolean;
}

/**
 * Credentials are accepted only as transient values. Callers must encrypt them
 * before persistence and must never include them in logs, queues or responses.
 */
export type ProviderCredentialValues = Record<string, string> & {
  secretKey: string;
  webhookSecret?: string;
};

export interface ValidateProviderCredentialsInput {
  provider: ProviderName;
  environment: ProviderEnvironment;
  credentials: ProviderCredentialValues;
}

export interface ProviderCredentialValidation {
  valid: boolean;
  externalAccountId?: string;
  /** Safe, non-secret reason suitable for an API error response. */
  reason?: string;
}

export interface ProviderAdapter {
  provider: ProviderName;
  validateCredentials(input: ValidateProviderCredentialsInput): Promise<ProviderCredentialValidation>;
  /** Present only for providers with active inbound webhook support. */
  verifyWebhookSignature?: ProviderWebhookAdapter["verifyWebhookSignature"];
  extractWebhookIdentity?: ProviderWebhookAdapter["extractWebhookIdentity"];
  normalizeEvent?: ProviderWebhookAdapter["normalizeEvent"];
}

/** Failure classes that callers must not conflate with bad credentials. */
export type ProviderValidationFailure =
  | "invalid_credentials"
  | "provider_unavailable"
  | "provider_timeout";

export class ProviderValidationError extends Error {
  public readonly code = "provider_validation_failed";
  public readonly provider: ProviderName;
  public readonly status?: number;
  public readonly failure: ProviderValidationFailure;

  constructor(
    provider: ProviderName,
    reason: string,
    status?: number,
    failure: ProviderValidationFailure = "provider_unavailable",
  ) {
    super(reason);
    this.name = "ProviderValidationError";
    this.provider = provider;
    this.status = status;
    this.failure = failure;
  }
}
