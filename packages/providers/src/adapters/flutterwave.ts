import {
  ProviderValidationError,
  type ProviderAdapter,
  type ProviderCredentialValidation,
  type ValidateProviderCredentialsInput,
} from "../types";
import {
  extractFlutterwaveWebhookIdentity,
  normalizeFlutterwaveEvent,
  verifyFlutterwaveWebhookSignature,
} from "../webhooks/flutterwave";

export interface FlutterwaveHttpResponseLike {
  readonly status: number;
  readonly ok: boolean;
  json(): Promise<unknown>;
}

export type FlutterwaveFetch = (
  url: string,
  init: { headers: Record<string, string>; signal?: AbortSignal },
) => Promise<FlutterwaveHttpResponseLike>;

const FLUTTERWAVE_API_URL = "https://api.flutterwave.com/v3";
/** Keep credential checks well inside the Lambda timeout. */
const VALIDATION_TIMEOUT_MS = 8_000;
const TEST_KEY_PREFIX = "FLWSECK_TEST-";
const LIVE_KEY_PREFIX = "FLWSECK-";

const TIMEOUT_MESSAGE = "Flutterwave credential validation timed out";
const UNAVAILABLE_MESSAGE = "Flutterwave credential validation is unavailable";
const NETWORK_MESSAGE = "Flutterwave credential validation could not be reached";
const MALFORMED_MESSAGE = "Flutterwave returned an unrecognized validation response";
const REJECTED_MESSAGE = "Flutterwave rejected the secret key";

function isFlutterwaveSuccessPayload(value: unknown): boolean {
  if (!value || typeof value !== "object") return false;
  const payload = value as { status?: unknown; data?: unknown };
  return payload.status === "success" && Array.isArray(payload.data);
}

function matchesEnvironment(secretKey: string, environment: "test" | "live"): boolean {
  return environment === "test"
    ? secretKey.startsWith(TEST_KEY_PREFIX)
    : secretKey.startsWith(LIVE_KEY_PREFIX);
}

/**
 * Flutterwave credential validation uses the documented bank-list endpoint as
 * a read-only authorization probe. The secret key is used only in the outbound
 * header and is never logged, stored, or included in an error.
 */
export function createFlutterwaveAdapter(
  fetchImpl: FlutterwaveFetch = fetch,
): ProviderAdapter {
  return {
    provider: "flutterwave",
    verifyWebhookSignature: verifyFlutterwaveWebhookSignature,
    extractWebhookIdentity: extractFlutterwaveWebhookIdentity,
    normalizeEvent: normalizeFlutterwaveEvent,

    async validateCredentials(
      input: ValidateProviderCredentialsInput,
    ): Promise<ProviderCredentialValidation> {
      const secretKey = input.credentials.secretKey.trim();

      if (!matchesEnvironment(secretKey, input.environment)) {
        return {
          valid: false,
          reason: `Flutterwave secret key must be a ${input.environment} key`,
        };
      }

      let response: FlutterwaveHttpResponseLike;
      try {
        response = await fetchImpl(`${FLUTTERWAVE_API_URL}/banks/NG`, {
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
          "flutterwave",
          timedOut ? TIMEOUT_MESSAGE : NETWORK_MESSAGE,
          undefined,
          timedOut ? "provider_timeout" : "provider_unavailable",
        );
      }

      if (response.status === 401 || response.status === 403) {
        return { valid: false, reason: REJECTED_MESSAGE };
      }

      if (!response.ok) {
        throw new ProviderValidationError(
          "flutterwave",
          UNAVAILABLE_MESSAGE,
          response.status,
          "provider_unavailable",
        );
      }

      let payload: unknown;
      try {
        payload = await response.json();
      } catch {
        throw new ProviderValidationError(
          "flutterwave",
          MALFORMED_MESSAGE,
          response.status,
          "provider_unavailable",
        );
      }

      if (!isFlutterwaveSuccessPayload(payload)) {
        throw new ProviderValidationError(
          "flutterwave",
          MALFORMED_MESSAGE,
          response.status,
          "provider_unavailable",
        );
      }

      return { valid: true };
    },
  };
}
