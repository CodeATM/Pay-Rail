import { createDecipheriv } from "node:crypto";
import { CREDENTIAL_ENVELOPE_VERSION, ProviderCredentialCryptoError } from "./types";
import type {
  EncryptedProviderCredentials,
  ProviderCredentialContext,
  ProviderCredentialValues,
} from "./types";

const NOT_SERIALIZED = "[NOT SERIALIZED]";

export function assertContext(context: ProviderCredentialContext): void {
  for (const value of [context.businessId, context.connectionId, context.provider]) {
    if (typeof value !== "string" || value.trim().length === 0) {
      throw new ProviderCredentialCryptoError("Invalid KMS encryption context");
    }
  }
}

export function serializeCredentials(values: ProviderCredentialValues): string {
  const entries = Object.entries(values).filter(([key, value]) => {
    return key.length > 0 && typeof value === "string";
  });
  if (entries.length === 0) {
    throw new ProviderCredentialCryptoError("No credential values were provided");
  }
  return JSON.stringify(Object.fromEntries(entries));
}

export function parseCredentials(plaintext: string): ProviderCredentialValues {
  let parsed: unknown;
  try {
    parsed = JSON.parse(plaintext);
  } catch {
    throw new ProviderCredentialCryptoError("Stored credentials could not be decoded");
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new ProviderCredentialCryptoError("Stored credentials could not be decoded");
  }

  const values: ProviderCredentialValues = {};
  for (const [key, value] of Object.entries(parsed)) {
    if (typeof value !== "string") {
      throw new ProviderCredentialCryptoError("Stored credentials could not be decoded");
    }
    values[key] = value;
  }
  return values;
}

export function formatCiphertext(iv: Uint8Array, encrypted: Uint8Array, tag: Uint8Array): string {
  return [
    `v${CREDENTIAL_ENVELOPE_VERSION}`,
    Buffer.from(iv).toString("base64url"),
    Buffer.from(encrypted).toString("base64url"),
    Buffer.from(tag).toString("base64url"),
  ].join(".");
}

export function parseCiphertext(ciphertext: string): {
  iv: Uint8Array;
  encrypted: Uint8Array;
  tag: Uint8Array;
} {
  const parts = ciphertext.split(".");
  if (parts.length !== 4 || parts[0] !== `v${CREDENTIAL_ENVELOPE_VERSION}`) {
    throw new ProviderCredentialCryptoError("Unsupported credential envelope version");
  }

  try {
    return {
      iv: Buffer.from(parts[1], "base64url"),
      encrypted: Buffer.from(parts[2], "base64url"),
      tag: Buffer.from(parts[3], "base64url"),
    };
  } catch {
    throw new ProviderCredentialCryptoError("Stored credentials could not be decoded");
  }
}

export function decryptPlaintext(
  envelope: EncryptedProviderCredentials,
  dataKey: Uint8Array,
  context: ProviderCredentialContext,
): string {
  assertContext(context);
  const { iv, encrypted, tag } = parseCiphertext(envelope.ciphertext);
  const decipher = createDecipheriv("aes-256-gcm", Buffer.from(dataKey), Buffer.from(iv));

  try {
    decipher.setAuthTag(Buffer.from(tag));
    return Buffer.concat([
      decipher.update(Buffer.from(encrypted)),
      decipher.final(),
    ]).toString("utf8");
  } catch {
    throw new ProviderCredentialCryptoError("Stored credentials could not be authenticated");
  }
}

/**
 * Used only to document that plaintext never crosses a serialization boundary.
 * Kept as a named constant so greps and reviews are unambiguous.
 */
export const PLAINTEXT_NEVER_SERIALIZED = NOT_SERIALIZED;
