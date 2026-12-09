import { KMSClient } from "@aws-sdk/client-kms";
import { AppError } from "@payrail/shared";
import {
  createProviderCredentialEncryptor,
  type ProviderCredentialContext,
  type ProviderCredentialEncryptor,
  type ProviderCredentialValues,
} from "@payrail/provider-credentials/encrypt";

/**
 * API-side factory. The returned object is intentionally encrypt-only; no
 * decrypt implementation is imported or exposed here.
 */
export function getProviderCredentialEncryptor(
  keyId: string | undefined,
  client: KMSClient = new KMSClient({}),
): ProviderCredentialEncryptor {
  return {
    async encrypt(values: ProviderCredentialValues, context: ProviderCredentialContext) {
      if (!keyId) {
        throw new AppError(
          503,
          "provider_credentials_unavailable",
          "Provider credentials KMS key is not configured",
        );
      }
      return createProviderCredentialEncryptor(client, keyId).encrypt(values, context);
    },
  };
}
