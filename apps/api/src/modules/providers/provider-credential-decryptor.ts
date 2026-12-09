import { KMSClient } from "@aws-sdk/client-kms";
import {
  createProviderCredentialDecryptor,
  type ProviderCredentialDecryptor,
} from "@payrail/provider-credentials/decrypt";

/**
 * API-side decrypt factory used by synchronous connection validation and webhook
 * credential resolution. The KMS key policy scopes this role to the exact
 * credential encryption context; no other API module imports the decrypt subpath.
 */
export function getProviderCredentialDecryptor(
  client: KMSClient = new KMSClient({}),
): ProviderCredentialDecryptor {
  return createProviderCredentialDecryptor(client);
}
