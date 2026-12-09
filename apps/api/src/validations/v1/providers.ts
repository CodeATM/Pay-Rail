import { PROVIDER_ENVIRONMENTS, PROVIDER_NAMES } from "@payrail/providers";
import { z } from "zod";

const credentialSchema = z
  .object({
    secretKey: z.string().trim().min(1).max(512),
    webhookSecret: z.string().trim().min(1).max(512).optional(),
  })
  .strict();

export const createProviderConnectionSchema = z
  .object({
    provider: z.enum(PROVIDER_NAMES),
    environment: z.enum(PROVIDER_ENVIRONMENTS),
    displayName: z.string().trim().min(1).max(120),
    credentials: credentialSchema,
  })
  .strict();

export const rotateProviderConnectionSchema = z
  .object({
    credentials: credentialSchema,
  })
  .strict();
