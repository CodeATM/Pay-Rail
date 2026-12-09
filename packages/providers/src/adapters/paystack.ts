import {
  ProviderValidationError,
  type ProviderAdapter,
  type ProviderCredentialValidation,
  type ValidateProviderCredentialsInput,
} from "../types";
import {
  extractPaystackWebhookIdentity,
  normalizePaystackEvent,
  verifyPaystackWebhookSignature,
} from "../webhooks/paystack";

export interface PaystackHttpResponseLike {
  readonly status: number;
  readonly ok: boolean;
  json(): Promise<unknown>;
}

export type PaystackFetch = (
  url: string,
  init: { headers: Record<string, string>; signal?: AbortSignal },
) => Promise<PaystackHttpResponseLike>;

const PAYSTACK_API_URL = "https://api.paystack.co";
/** Keep credential checks well inside the Lambda timeout. */
const VALIDATION_TIMEOUT_MS = 8_000;

function isPaystackSuccessPayload(value: unknown): boolean {
  if (!value || typeof value !== "object") return false;
  const payload = value as { status?: unknown; data?: unknown };
  return payload.status === true && Array.isArray(payload.data);
}

/**
 * Paystack is the only provider with a functional adapter in this milestone.
 * The secret key is used only for the outbound request and is never stored,
 * logged or included in an error.
 */
export function createPaystackAdapter(fetchImpl: PaystackFetch = fetch): ProviderAdapter {
  return {
    provider: "paystack",
    verifyWebhookSignature: verifyPaystackWebhookSignature,
    extractWebhookIdentity: extractPaystackWebhookIdentity,
    normalizeEvent: normalizePaystackEvent,

    async validateCredentials(
      input: ValidateProviderCredentialsInput,
    ): Promise<ProviderCredentialValidation> {
      const secretKey = input.credentials.secretKey.trim();
      const expectedPrefix = input.environment === "test" ? "sk_test_" : "sk_live_";

      if (!secretKey.startsWith(expectedPrefix)) {
        return {
          valid: false,
          reason: `Paystack secret key must be a ${input.environment} key`,
        };
      }

      let response: PaystackHttpResponseLike;
      try {
        response = await fetchImpl(`${PAYSTACK_API_URL}/bank?perPage=1&country=nigeria`, {
          headers: {
            Authorization: `Bearer ${secretKey}`,
            "Content-Type": "application/json",
          },
          signal: AbortSignal.timeout(VALIDATION_TIMEOUT_MS),
        });
      } catch (error) {
        const name = error instanceof Error ? error.name : "";
        const timedOut = name === "TimeoutError" || name === "AbortError";
        throw new ProviderValidationError(
          "paystack",
          timedOut
            ? "Paystack credential validation timed out"
            : "Paystack credential validation is unavailable",
          undefined,
          timedOut ? "provider_timeout" : "provider_unavailable",
        );
      }

      if (response.status === 401 || response.status === 403) {
        return {
          valid: false,
          reason: "Paystack rejected the secret key",
        };
      }

      if (!response.ok) {
        throw new ProviderValidationError(
          "paystack",
          "Paystack credential validation is unavailable",
          response.status,
          "provider_unavailable",
        );
      }

      let payload: unknown;
      try {
        payload = await response.json();
      } catch {
        throw new ProviderValidationError(
          "paystack",
          "Paystack credential validation is unavailable",
          response.status,
          "provider_unavailable",
        );
      }

      if (!isPaystackSuccessPayload(payload)) {
        return {
          valid: false,
          reason: "Paystack credential validation failed",
        };
      }

      return { valid: true };
    },
  };
}
