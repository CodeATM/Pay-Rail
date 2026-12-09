import { z } from "zod";

/**
 * Standard reusable postal address shape.
 * Keep this as the canonical address contract for API payloads and domain objects.
 */
export const addressSchema = z.object({
  line1: z.string().trim().min(1).max(200),
  line2: z.string().trim().max(200).optional().nullable(),
  city: z.string().trim().min(1).max(120),
  state: z.string().trim().max(120).optional().nullable(),
  postalCode: z.string().trim().max(32).optional().nullable(),
  country: z
    .string()
    .trim()
    .length(2)
    .transform((value) => value.toUpperCase()),
});

export type Address = z.infer<typeof addressSchema>;

export const optionalAddressSchema = addressSchema.optional().nullable();

export type OptionalAddress = z.infer<typeof optionalAddressSchema>;

export function normalizeAddress(
  address: Address | null | undefined,
): {
  line1: string;
  line2: string | null;
  city: string;
  state: string | null;
  postalCode: string | null;
  country: string;
} | null {
  if (!address) return null;
  return {
    line1: address.line1.trim(),
    line2: address.line2?.trim() ? address.line2.trim() : null,
    city: address.city.trim(),
    state: address.state?.trim() ? address.state.trim() : null,
    postalCode: address.postalCode?.trim() ? address.postalCode.trim() : null,
    country: address.country.trim().toUpperCase(),
  };
}
