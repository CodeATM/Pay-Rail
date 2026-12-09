export const CREDENTIAL_ENVELOPE_VERSION = 1 as const;

/**
 * KMS encryption context is mandatory. These keys are also enforced by the
 * scoped IAM policies in infrastructure/github-oidc.yaml.
 */
export interface ProviderCredentialContext {
  businessId: string;
  connectionId: string;
  provider: string;
}

export interface EncryptedProviderCredentials {
  version: typeof CREDENTIAL_ENVELOPE_VERSION;
  ciphertext: string;
  encryptedDataKey: string;
  keyId: string;
}

/** Only string-valued credential fields are encrypted. */
export type ProviderCredentialValues = Record<string, string>;

export interface ProviderCredentialEncryptor {
  encrypt(
    values: ProviderCredentialValues,
    context: ProviderCredentialContext,
  ): Promise<EncryptedProviderCredentials>;
}

export interface ProviderCredentialDecryptor {
  decrypt(
    envelope: EncryptedProviderCredentials,
    context: ProviderCredentialContext,
  ): Promise<ProviderCredentialValues>;
}

export class ProviderCredentialCryptoError extends Error {
  public readonly code = "provider_credential_crypto_error";

  constructor(message: string) {
    super(message);
    this.name = "ProviderCredentialCryptoError";
  }
}
