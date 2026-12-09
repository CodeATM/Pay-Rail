import { GenerateDataKeyCommand, type KMSClient } from "@aws-sdk/client-kms";
import { createCipheriv, randomBytes } from "node:crypto";
import { assertContext, formatCiphertext, serializeCredentials } from "./codec";
import {
  CREDENTIAL_ENVELOPE_VERSION,
  ProviderCredentialCryptoError,
  type EncryptedProviderCredentials,
  type ProviderCredentialContext,
  type ProviderCredentialEncryptor,
  type ProviderCredentialValues,
} from "./types";

export type {
  ProviderCredentialContext,
  ProviderCredentialEncryptor,
  ProviderCredentialValues,
} from "./types";

/**
 * Encryption-side entry point. API code imports only this subpath; it has no
 * access to the decrypt implementation.
 */
export function createProviderCredentialEncryptor(
  client: KMSClient,
  keyId: string,
): ProviderCredentialEncryptor {
  if (!keyId.trim()) {
    throw new ProviderCredentialCryptoError("A KMS key id is required");
  }

  return {
    async encrypt(
      values: ProviderCredentialValues,
      context: ProviderCredentialContext,
    ): Promise<EncryptedProviderCredentials> {
      assertContext(context);
      const plaintext = serializeCredentials(values);
      const response = await client.send(
        new GenerateDataKeyCommand({
          KeyId: keyId,
          KeySpec: "AES_256",
          EncryptionContext: {
            businessId: context.businessId,
            connectionId: context.connectionId,
            provider: context.provider,
          },
        }),
      );

      if (!response.Plaintext || !response.CiphertextBlob) {
        throw new ProviderCredentialCryptoError("KMS did not return a data key");
      }

      const dataKey = Buffer.from(response.Plaintext);
      try {
        const iv = randomBytes(12);
        const cipher = createCipheriv("aes-256-gcm", dataKey, iv);
        const encrypted = Buffer.concat([cipher.update(plaintext, "utf8"), cipher.final()]);

        return {
          version: CREDENTIAL_ENVELOPE_VERSION,
          ciphertext: formatCiphertext(iv, encrypted, cipher.getAuthTag()),
          encryptedDataKey: Buffer.from(response.CiphertextBlob).toString("base64url"),
          keyId,
        };
      } finally {
        dataKey.fill(0);
      }
    },
  };
}
