import { createPublicId, randomToken, sha256Hex } from "@payrail/shared";

export function createOpaqueToken(bytes = 32): { token: string; tokenHash: string } {
  const token = randomToken(bytes);
  return { token, tokenHash: sha256Hex(token) };
}

/**
 * Short, user-facing verification/reset code. It uses the same seven-character
 * uppercase alphanumeric shape as public IDs, but it is a single-use secret and
 * must never be used as a resource identifier.
 */
export function createVerificationCode(): { token: string; tokenHash: string } {
  const token = createPublicId();
  return { token, tokenHash: sha256Hex(token) };
}

export function normalizeVerificationCode(token: string): string {
  return token.trim().toUpperCase();
}

export function hashToken(token: string): string {
  return sha256Hex(token);
}

export function hashVerificationCode(token: string): string {
  return sha256Hex(normalizeVerificationCode(token));
}
