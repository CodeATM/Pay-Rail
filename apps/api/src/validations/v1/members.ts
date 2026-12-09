import { z } from "zod";

const businessRole = z.enum(["owner", "admin", "member"]);
const memberPublicId = z
  .string()
  .trim()
  .toUpperCase()
  .regex(/^[A-Z0-9]{7}$/, "Must be a 7-character alphanumeric user ID");

export const inviteMemberSchema = z
  .object({
    email: z.string().trim().email().max(320),
    role: businessRole,
  })
  .strict();

export const memberPublicIdSchema = z
  .object({
    userPublicId: memberPublicId,
  })
  .passthrough();

export const changeMemberRoleSchema = z
  .object({
    role: businessRole,
  })
  .strict();

export const acceptInvitationSchema = z
  .object({
    token: z.string().trim().min(40).max(200),
  })
  .strict();
