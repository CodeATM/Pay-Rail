import { createHmac, timingSafeEqual } from "node:crypto";
import type { NextFunction, Request, Response } from "express";
import { BadRequestError, UnauthorizedError } from "@payrail/shared";

export type WebhookSignatureAlgorithm = "sha256" | "sha512";

export interface WebhookSignatureOptions {
  secret: string;
  header: string;
  algorithm?: WebhookSignatureAlgorithm;
  prefix?: string;
}

export function verifyWebhookSignature(input: {
  rawBody: Buffer | undefined;
  signature: string | undefined;
  secret: string;
  algorithm?: WebhookSignatureAlgorithm;
  prefix?: string;
}): boolean {
  if (!input.rawBody || !input.signature || !input.secret) {
    return false;
  }

  const prefix = input.prefix ?? "";
  if (prefix && !input.signature.startsWith(prefix)) {
    return false;
  }

  const provided = input.signature.slice(prefix.length);
  if (!/^[0-9a-fA-F]+$/.test(provided) || provided.length % 2 !== 0) {
    return false;
  }

  const expected = createHmac(input.algorithm ?? "sha256", input.secret)
    .update(input.rawBody)
    .digest();
  let supplied: Buffer;
  try {
    supplied = Buffer.from(provided, "hex");
  } catch {
    return false;
  }

  return expected.length === supplied.length && timingSafeEqual(expected, supplied);
}

/**
 * Mount this middleware before any code that interprets or persists a webhook
 * event. It verifies the exact bytes stored in `req.rawBody`, never `req.body`.
 */
export function requireWebhookSignature(options: WebhookSignatureOptions) {
  return (req: Request, _res: Response, next: NextFunction): void => {
    try {
      if (!req.rawBody) {
        throw new BadRequestError("Webhook body is not available for verification");
      }
      const signature = req.get(options.header);
      if (!verifyWebhookSignature({ rawBody: req.rawBody, signature, ...options })) {
        throw new UnauthorizedError("Invalid webhook signature");
      }
      next();
    } catch (error) {
      next(error);
    }
  };
}
