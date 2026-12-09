import type { BusinessEnvironment } from "@payrail/config";
import type { Db } from "@payrail/database";
import {
  addresses,
  businesses,
  isPublicIdConflict,
  isUniqueViolation,
  memberships,
  users,
} from "@payrail/database";
import { SendEmailTemplate, type EmailPublisher } from "@payrail/email-contracts";
import {
  ConflictError,
  ForbiddenError,
  NotFoundError,
  createAppId,
  createPublicId,
  normalizeAddress,
  nowUtc,
  type Address,
} from "@payrail/shared";
import { and, eq } from "drizzle-orm";
import { insertAuditLog } from "../audit/audit.service";
import {
  authorizeTenant,
  tenantAuditActor,
  type AuthIdentity,
} from "../tenancy/tenant.service";

const MAX_CREATE_ATTEMPTS = 8;

function slugify(input: string): string {
  return (
    input
      .toLowerCase()
      .trim()
      .replace(/[^a-z0-9]+/g, "-")
      .replace(/^-+|-+$/g, "")
      .slice(0, 60) || `business-${createAppId().slice(0, 6).toLowerCase()}`
  );
}

function isBusinessCreateConflict(error: unknown): boolean {
  if (!isUniqueViolation(error)) return false;
  return (
    isPublicIdConflict(error, "businesses_public_id_uq") ||
    isPublicIdConflict(error, "businesses_slug_uq")
  );
}

export async function createBusiness(
  db: Db,
  input: {
    userId: string;
    name: string;
    email: string;
    environment: BusinessEnvironment;
    address?: Address | null;
  },
  emailPublisher: EmailPublisher,
  liveMode = false,
) {
  const userRows = await db
    .select({
      id: users.id,
      email: users.email,
      emailVerifiedAt: users.emailVerifiedAt,
      isActive: users.isActive,
    })
    .from(users)
    .where(eq(users.id, input.userId))
    .limit(1);
  const user = userRows[0];
  if (!user || !user.isActive) {
    throw new NotFoundError("User not found");
  }
  if (!user.emailVerifiedAt) {
    throw new ForbiddenError("Email verification required before creating a business");
  }

  const businessEmail = input.email.trim().toLowerCase();
  const businessName = input.name.trim();
  const normalizedAddress = normalizeAddress(input.address);
  const baseSlug = slugify(businessName);

  // Each attempt owns its own transaction. A unique violation aborts a
  // PostgreSQL transaction, so retries must recreate the whole transaction
  // rather than issuing more statements inside the failed one.
  for (let attempt = 0; attempt < MAX_CREATE_ATTEMPTS; attempt += 1) {
    const now = nowUtc();
    const businessId = createAppId();
    const membershipId = createAppId();
    const publicId = createPublicId();
    const slug =
      attempt === 0
        ? baseSlug
        : `${baseSlug.slice(0, 50)}-${createAppId().slice(-6).toLowerCase()}`;

    try {
      await db.transaction(async (tx) => {
        await tx.insert(businesses).values({
          id: businessId,
          publicId,
          name: businessName,
          slug,
          email: businessEmail,
          environment: input.environment,
          status: "pending",
          createdAt: now,
          updatedAt: now,
        });
        await tx.insert(memberships).values({
          id: membershipId,
          businessId,
          userId: input.userId,
          role: "owner",
          status: "active",
          createdAt: now,
          updatedAt: now,
        });
        if (normalizedAddress) {
          await tx.insert(addresses).values({
            id: createAppId(),
            userId: null,
            businessId,
            line1: normalizedAddress.line1,
            line2: normalizedAddress.line2,
            city: normalizedAddress.city,
            state: normalizedAddress.state,
            postalCode: normalizedAddress.postalCode,
            country: normalizedAddress.country,
            createdAt: now,
            updatedAt: now,
          });
        }
        await insertAuditLog(tx, {
          businessId,
          actorId: input.userId,
          action: "business.created",
          resourceType: "business",
          resourceId: publicId,
          metadata: { environment: input.environment, status: "pending" },
        });
      });

      await emailPublisher.publish(
        SendEmailTemplate(
          "business.registration_confirmation",
          [{ email: businessEmail }],
          {
            businessName,
            businessEmail,
            environment: input.environment,
            status: "pending",
          },
          { liveMode, subject: "Your PayRail business was created" },
        ),
      );

      const rows = await db.select().from(businesses).where(eq(businesses.id, businessId)).limit(1);
      return rows[0]!;
    } catch (error) {
      if (isBusinessCreateConflict(error)) continue;
      throw error;
    }
  }

  throw new ConflictError("Unable to create a unique business");
}

export async function listBusinessesForUser(db: Db, userId: string) {
  const rows = await db
    .select({ business: businesses })
    .from(memberships)
    .innerJoin(businesses, eq(businesses.id, memberships.businessId))
    .where(and(eq(memberships.userId, userId), eq(memberships.status, "active")));
  return rows.map((row: { business: typeof businesses.$inferSelect }) => row.business);
}

export async function getBusinessForUser(
  db: Db,
  identity: AuthIdentity,
  businessPublicId: string,
) {
  // Read-only lifecycle status remains visible to active members so owners can
  // see why write operations are gated after submission or suspension.
  const tenant = await authorizeTenant(db, identity, businessPublicId, {
    statuses: ["pending", "active", "suspended", "rejected"],
    permission: "view_business",
  });
  const rows = await db
    .select()
    .from(businesses)
    .where(eq(businesses.id, tenant.businessId))
    .limit(1);
  if (!rows[0]) throw new NotFoundError("Business not found");
  return rows[0];
}

export async function updateBusinessForUser(
  db: Db,
  identity: AuthIdentity,
  businessPublicId: string,
  patch: { name?: string; email?: string },
) {
  const tenant = await authorizeTenant(db, identity, businessPublicId, {
    statuses: ["active"],
    permission: "update_business",
  });
  const now = nowUtc();
  const updates: Partial<typeof businesses.$inferInsert> = { updatedAt: now };
  if (patch.name !== undefined) updates.name = patch.name.trim();
  if (patch.email !== undefined) updates.email = patch.email.trim().toLowerCase();

  const actor = tenantAuditActor(tenant);
  await db.transaction(async (tx) => {
    await tx.update(businesses).set(updates).where(eq(businesses.id, tenant.businessId));
    await insertAuditLog(tx, {
      businessId: tenant.businessId,
      actorId: actor.actorId,
      actorType: actor.actorType,
      action: "business.updated",
      resourceType: "business",
      resourceId: tenant.businessPublicId,
      metadata: { fields: Object.keys(patch).sort() },
    });
  });

  return getBusinessForUser(db, identity, businessPublicId);
}
