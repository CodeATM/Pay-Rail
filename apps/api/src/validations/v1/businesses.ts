import { BUSINESS_ENVIRONMENTS } from "@payrail/config";
import { optionalAddressSchema } from "@payrail/shared";
import { z } from "zod";

export const createBusinessSchema = z.object({
  name: z.string().trim().min(1).max(200),
  email: z.string().email().max(320),
  environment: z.enum(BUSINESS_ENVIRONMENTS).default("sandbox"),
  address: optionalAddressSchema,
});

export const updateBusinessSchema = z
  .object({
    name: z.string().trim().min(1).max(200).optional(),
    email: z.string().email().max(320).optional(),
  })
  .refine((value) => value.name !== undefined || value.email !== undefined, {
    message: "At least one field is required",
  });
