import { z } from "zod";

export const businessStatusSchema = z
  .object({
    status: z.enum(["pending", "active", "suspended", "rejected"]),
    reason: z.string().trim().min(10).max(1000).optional(),
  })
  .strict()
  .refine((value) => {
    const needsReason = value.status === "suspended" || value.status === "rejected";
    return !needsReason || Boolean(value.reason);
  }, {
    message: "A reason is required for suspension or rejection",
    path: ["reason"],
  });
