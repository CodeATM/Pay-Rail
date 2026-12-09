import { DecryptCommand, type KMSClient } from "@aws-sdk/client-kms";
import { decryptPlaintext, parseCredentials } from "./codec";
import {
  ProviderCredentialCryptoError,
  type EncryptedProviderCredentials,
  type ProviderCredentialContext,
  type ProviderCredentialDecryptor,
  type ProviderCredentialValues,
} from "./types";

export type {
  ProviderCredentialContext,
  ProviderCredentialDecryptor,
  ProviderCredentialValues,
} from "./types";

/**
 * Decryption-side entry point. The API imports this subpath only from its
 * dedicated synchronous validation factory.
 */
export function createProviderCredentialDecryptor(client: KMSClient): ProviderCredentialDecryptor {
  return {
    async decrypt(
      envelope: EncryptedProviderCredentials,
      context: ProviderCredentialContext,
    ): Promise<ProviderCredentialValues> {
      if (envelope.version !== 1) {
        throw new ProviderCredentialCryptoError("Unsupported credential envelope version");
      }

      const response = await client.send(
        new DecryptCommand({
          CiphertextBlob: Buffer.from(envelope.encryptedDataKey, "base64url"),
          KeyId: envelope.keyId,
          EncryptionContext: {
            businessId: context.businessId,
            connectionId: context.connectionId,
            provider: context.provider,
          },
        }),
      );

      if (!response.Plaintext) {
        throw new ProviderCredentialCryptoError("KMS did not return a data key");
      }

      const dataKey = Buffer.from(response.Plaintext);
      try {
        return parseCredentials(decryptPlaintext(envelope, dataKey, context));
      } finally {
        dataKey.fill(0);
      }
    },
  };
}
