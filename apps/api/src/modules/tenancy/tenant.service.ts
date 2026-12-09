import type { Db } from "@payrail/database";
import { businesses, memberships } from "@payrail/database";
import {
  ForbiddenError,
  NotFoundError,
  isPublicId,
  normalizePublicId,
} from "@payrail/shared";
import { and, eq } from "drizzle-orm";
import { hasTenantPermission, type BusinessRole, type TenantPermission } from "./rbac";

type BusinessStatus = typeof businesses.$inferSelect.status;

export type AuthIdentity = {
  userId: string;
  businessId: string | null;
  businessPublicId: string | null;
  authMethod: "session" | "api_key";
  apiKeyId?: string | null;
  apiKeyPublicId?: string | null;
};

export interface TenantContext {
  businessId: string;
  businessPublicId: string;
  businessName: string;
  businessStatus: BusinessStatus;
  role: BusinessRole;
  authMethod: AuthIdentity["authMethod"];
  userId: string;
  apiKeyId: string | null;
  apiKeyPublicId: string | null;
}

export interface AuthorizeTenantOptions {
  /** Business lifecycle states allowed for this operation. Defaults to active. */
  statuses?: readonly BusinessStatus[];
  /** Business-role permission to enforce. */
  permission?: TenantPermission;
  /** Restrict the operation to a user session. API keys are rejected here. */
  requireSession?: boolean;
}

/**
 * Membership-only check retained for service-layer defense in depth. Business
 * status and role checks happen centrally in `authorizeTenant`.
 */
export async function assertActiveMembership(db: Db, userId: string, businessId: string) {
  const rows = await db
    .select({ id: memberships.id, role: memberships.role })
    .from(memberships)
    .where(
      and(
        eq(memberships.userId, userId),
        eq(memberships.businessId, businessId),
        eq(memberships.status, "active"),
      ),
    )
    .limit(1);
  const row = rows[0];
  if (!row) throw new ForbiddenError("Access denied");
  return row;
}

/**
 * The only tenant authorization entry point. It re-resolves the public handle
 * against a live membership (or a business-scoped API key) and enforces both
 * business lifecycle status and the business-role permission matrix.
 */
export async function authorizeTenant(
  db: Db,
  identity: AuthIdentity,
  publicId: string,
  options: AuthorizeTenantOptions = {},
): Promise<TenantContext> {
  const normalized = normalizePublicId(publicId);
  if (!isPublicId(normalized)) throw new NotFoundError("Business not found");

  let context: TenantContext;

  if (identity.authMethod === "api_key") {
    const rows = await db
      .select({ business: businesses })
      .from(businesses)
      .where(eq(businesses.publicId, normalized))
      .limit(1);
    const business = rows[0]?.business;
    if (
      !business ||
      business.id !== identity.businessId ||
      business.publicId !== identity.businessPublicId
    ) {
      throw new ForbiddenError("Access denied");
    }
    context = {
      businessId: business.id,
      businessPublicId: business.publicId,
      businessName: business.name,
      businessStatus: business.status,
      // API keys are business-scoped machine credentials by design. They do
      // not confer platform administrator privileges or a membership role.
      role: "owner",
      authMethod: "api_key",
      userId: identity.userId,
      apiKeyId: identity.apiKeyId ?? null,
      apiKeyPublicId: identity.apiKeyPublicId ?? null,
    };
  } else {
    const rows = await db
      .select({ membership: memberships, business: businesses })
      .from(businesses)
      .innerJoin(memberships, eq(memberships.businessId, businesses.id))
      .where(
        and(
          eq(businesses.publicId, normalized),
          eq(memberships.userId, identity.userId),
          eq(memberships.status, "active"),
        ),
      )
      .limit(1);
    const row = rows[0];
    if (!row) throw new NotFoundError("Business not found");
    context = {
      businessId: row.business.id,
      businessPublicId: row.business.publicId,
      businessName: row.business.name,
      businessStatus: row.business.status,
      role: row.membership.role ?? "member",
      authMethod: "session",
      userId: identity.userId,
      apiKeyId: null,
      apiKeyPublicId: null,
    };
  }

  if (options.requireSession && context.authMethod !== "session") {
    throw new ForbiddenError("Session authentication required");
  }
  const allowedStatuses = options.statuses ?? ["active"];
  if (!allowedStatuses.includes(context.businessStatus)) {
    throw new ForbiddenError("Business is not active");
  }
  if (options.permission && !hasTenantPermission(context.role, options.permission)) {
    throw new ForbiddenError("Insufficient business role");
  }
  return context;
}

export function tenantAuditActor(context: TenantContext): {
  actorId: string;
  actorType: "user" | "api_key";
} {
  return context.authMethod === "api_key"
    ? { actorId: context.apiKeyId ?? context.userId, actorType: "api_key" }
    : { actorId: context.userId, actorType: "user" };
}

/** Backwards-compatible helper for callers that only need the internal ID. */
export async function resolveBusinessIdForUser(
  db: Db,
  userId: string,
  publicId: string,
): Promise<string> {
  const context = await authorizeTenant(
    db,
    {
      userId,
      businessId: null,
      businessPublicId: null,
      authMethod: "session",
    },
    publicId,
  );
  return context.businessId;
}
