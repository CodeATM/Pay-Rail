import type { Db } from "@payrail/database";
import { businesses } from "@payrail/database";
import { NotFoundError, ValidationError, isPublicId, normalizePublicId, nowUtc } from "@payrail/shared";
import { eq } from "drizzle-orm";
import { insertAuditLog } from "../audit/audit.service";

export interface PlatformAdminDependencies {
  db: Db;
}

export type BusinessStatusChange = "pending" | "active" | "suspended" | "rejected";

async function findBusiness(db: Db, publicId: string) {
  const normalized = normalizePublicId(publicId);
  if (!isPublicId(normalized)) throw new NotFoundError("Business not found");
  const rows = await db
    .select()
    .from(businesses)
    .where(eq(businesses.publicId, normalized))
    .limit(1);
  const business = rows[0];
  if (!business) throw new NotFoundError("Business not found");
  return business;
}

export async function changeBusinessStatus(
  deps: PlatformAdminDependencies,
  actorId: string,
  businessPublicId: string,
  input: { status: BusinessStatusChange; reason?: string },
): Promise<{ business_public_id: string; status: BusinessStatusChange }> {
  if ((input.status === "suspended" || input.status === "rejected") && !input.reason?.trim()) {
    throw new ValidationError("A reason is required for suspension or rejection");
  }
  const business = await findBusiness(deps.db, businessPublicId);
  if (business.status === input.status) {
    throw new ValidationError("Business is already in that status");
  }

  const now = nowUtc();
  await deps.db.transaction(async (tx) => {
    await tx
      .update(businesses)
      .set({ status: input.status, updatedAt: now })
      .where(eq(businesses.id, business.id));
    await insertAuditLog(tx, {
      businessId: business.id,
      actorId,
      actorType: "platform_admin",
      action: "business.status_changed",
      resourceType: "business",
      resourceId: business.publicId,
      metadata: {
        from_status: business.status,
        to_status: input.status,
        ...(input.reason ? { reason_provided: true } : {}),
      },
    });
  });

  return { business_public_id: business.publicId, status: input.status };
}
