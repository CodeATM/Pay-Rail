import { z } from "zod";

const verificationCode = z
  .string()
  .trim()
  .toUpperCase()
  .regex(/^[A-Z0-9]{7}$/, "Must be a 7-character alphanumeric code");

export const registerSchema = z.object({
  email: z.string().email().max(320),
  password: z.string().min(12).max(128),
  firstName: z.string().trim().min(1).max(100),
  lastName: z.string().trim().min(1).max(100),
});

export const loginSchema = z.object({
  email: z.string().email().max(320),
  password: z.string().min(1).max(128),
  /** Explicit tenant choice, required by business logic when memberships are ambiguous. */
  businessPublicId: z
    .string()
    .trim()
    .toUpperCase()
    .regex(/^[A-Z0-9]{7}$/, "Must be a 7-character alphanumeric business ID")
    .optional(),
});

export const emailVerificationConfirmSchema = z.object({
  email: z.string().email().max(320),
  token: verificationCode,
});

export const passwordResetRequestSchema = z.object({
  email: z.string().email().max(320),
});

export const passwordResetConfirmSchema = z.object({
  token: verificationCode,
  password: z.string().min(12).max(128),
});
