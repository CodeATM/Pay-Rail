import { z } from "zod";

const apiKeyPublicId = z
  .string()
  .trim()
  .toUpperCase()
  .regex(/^[A-Z0-9]{7}$/, "Must be a 7-character alphanumeric API key ID");

export const createApiKeySchema = z
  .object({
    name: z.string().trim().min(1).max(120),
  })
  .strict();

export const apiKeyPublicIdSchema = z
  .object({
    apiKeyPublicId,
  })
  .passthrough();
