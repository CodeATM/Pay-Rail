import type { Env } from "@payrail/config";
import type { Db } from "@payrail/database";
import {
  businessInvitations,
  businesses,
  isPublicIdConflict,
  isUniqueViolation,
  memberships,
  users,
} from "@payrail/database";
import {
  getEmailPublisher,
  SendEmailTemplate,
  type EmailPublisher,
} from "@payrail/email-contracts";
import {
  ConflictError,
  ForbiddenError,
  NotFoundError,
  ValidationError,
  createAppId,
  isPublicId,
  normalizePublicId,
  nowUtc,
} from "@payrail/shared";
import { and, count, eq, gt, isNull, lte } from "drizzle-orm";
import { insertAuditLog } from "../audit/audit.service";
import { createOpaqueToken, hashToken } from "../identity/tokens";
import {
  authorizeTenant,
  tenantAuditActor,
  type AuthIdentity,
} from "../tenancy/tenant.service";
import type { BusinessRole } from "../tenancy/rbac";

export interface MembershipDependencies {
  db: Db;
  env: Env;
  emailPublisher?: EmailPublisher;
  liveMode?: boolean;
}

function publisher(deps: MembershipDependencies): EmailPublisher {
  return deps.emailPublisher ?? getEmailPublisher(deps.env.EMAIL_QUEUE_URL);
}

function normalizedUserPublicId(value: string): string {
  const normalized = normalizePublicId(value);
  if (!isPublicId(normalized)) throw new NotFoundError("Member not found");
  return normalized;
}

/** Membership changes require a human session, not a machine API key. */
function requireSessionActor(
  identity: AuthIdentity,
  tenant: Awaited<ReturnType<typeof authorizeTenant>>,
): void {
  if (identity.authMethod !== "session" || tenant.authMethod !== "session") {
    throw new ForbiddenError("Membership changes require a user session");
  }
}

async function findTargetMembership(db: Db, businessId: string, userPublicId: string) {
  const rows = await db
    .select({ membership: memberships, user: users })
    .from(memberships)
    .innerJoin(users, eq(users.id, memberships.userId))
    .where(
      and(
        eq(memberships.businessId, businessId),
        eq(users.publicId, normalizedUserPublicId(userPublicId)),
        eq(memberships.status, "active"),
      ),
    )
    .limit(1);
  const row = rows[0];
  if (!row) throw new NotFoundError("Member not found");
  return row;
}

export async function listMembers(
  deps: MembershipDependencies,
  identity: AuthIdentity,
  businessPublicId: string,
) {
  const tenant = await authorizeTenant(deps.db, identity, businessPublicId, {
    statuses: ["pending", "active", "suspended", "rejected"],
    permission: "view_members",
  });
  const rows = await dbRows(deps.db, tenant.businessId);
  return rows.map((row) => ({
    user_public_id: row.user.publicId,
    email: row.user.email,
    role: row.membership.role,
    status: row.membership.status,
    joined_at: row.membership.createdAt,
  }));
}

async function dbRows(db: Db, businessId: string) {
  return db
    .select({ membership: memberships, user: users })
    .from(memberships)
    .innerJoin(users, eq(users.id, memberships.userId))
    .where(and(eq(memberships.businessId, businessId), eq(memberships.status, "active")));
}

export async function inviteMember(
  deps: MembershipDependencies,
  identity: AuthIdentity,
  businessPublicId: string,
  input: { email: string; role: BusinessRole; inviterEmail?: string | null },
) {
  const tenant = await authorizeTenant(deps.db, identity, businessPublicId, {
    statuses: ["active"],
    permission: "invite_members",
  });
  requireSessionActor(identity, tenant);
  if (input.role === "owner") {
    throw new ValidationError("Ownership must be transferred explicitly");
  }

  const email = input.email.trim().toLowerCase();
  const now = nowUtc();
  const expiresAt = new Date(now.getTime() + deps.env.INVITATION_TTL_MINUTES * 60 * 1000);
  const invitationId = createAppId();
  const token = createOpaqueToken(32);
  const actor = tenantAuditActor(tenant);

  try {
    await deps.db.transaction(async (tx) => {
      // Expiry cannot be part of the unique partial-index predicate because
      // now() is not IMMUTABLE. Retire expired invitations first so a fresh
      // invitation for the same email can be inserted safely.
      await tx
        .update(businessInvitations)
        .set({ revokedAt: now, updatedAt: now })
        .where(
          and(
            eq(businessInvitations.businessId, tenant.businessId),
            eq(businessInvitations.email, email),
            isNull(businessInvitations.acceptedAt),
            isNull(businessInvitations.revokedAt),
            lte(businessInvitations.expiresAt, now),
          ),
        );
      await tx.insert(businessInvitations).values({
        id: invitationId,
        businessId: tenant.businessId,
        email,
        role: input.role,
        tokenHash: token.tokenHash,
        invitedByUserId: tenant.userId,
        expiresAt,
        createdAt: now,
        updatedAt: now,
      });
      await insertAuditLog(tx, {
        businessId: tenant.businessId,
        actorId: actor.actorId,
        actorType: actor.actorType,
        action: "membership.invited",
        resourceType: "membership_invitation",
        resourceId: invitationId,
        metadata: { email, role: input.role },
      });
    });
  } catch (error) {
    if (isPublicIdConflict(error, "business_invitations_pending_uq")) {
      throw new ConflictError("An active invitation already exists for this email");
    }
    throw error;
  }

  const invitationUrl = deps.env.APP_BASE_URL
    ? `${deps.env.APP_BASE_URL}/invitations?token=${encodeURIComponent(token.token)}`
    : undefined;
  await publisher(deps).publish(
    SendEmailTemplate(
      "business.member_invitation",
      [{ email }],
      {
        token: token.token,
        businessName: tenant.businessName,
        inviterName: input.inviterEmail ?? null,
        role: input.role,
        expiresAt: expiresAt.toISOString(),
        invitationUrl,
      },
      { liveMode: deps.liveMode ?? deps.env.NODE_ENV === "production" },
    ),
  );

  return {
    email,
    role: input.role,
    expires_at: expiresAt,
  };
}

export async function acceptInvitation(
  deps: MembershipDependencies,
  userId: string,
  token: string,
) {
  const now = nowUtc();
  const tokenHash = hashToken(token);
  const userRows = await deps.db
    .select({ id: users.id, email: users.email, isActive: users.isActive })
    .from(users)
    .where(eq(users.id, userId))
    .limit(1);
  const user = userRows[0];
  if (!user || !user.isActive) throw new ForbiddenError("Access denied");

  const invitationRows = await deps.db
    .select({ invitation: businessInvitations })
    .from(businessInvitations)
    .where(eq(businessInvitations.tokenHash, tokenHash))
    .limit(1);
  const invitation = invitationRows[0]?.invitation;
  if (
    !invitation ||
    invitation.acceptedAt ||
    invitation.revokedAt ||
    invitation.expiresAt <= now ||
    invitation.email !== user.email.trim().toLowerCase()
  ) {
    throw new NotFoundError("Invitation not found");
  }

  return deps.db.transaction(async (tx) => {
    const claimed = await tx
      .update(businessInvitations)
      .set({ acceptedAt: now, updatedAt: now })
      .where(
        and(
          eq(businessInvitations.id, invitation.id),
          isNull(businessInvitations.acceptedAt),
          isNull(businessInvitations.revokedAt),
          gt(businessInvitations.expiresAt, now),
        ),
      )
      .returning({ id: businessInvitations.id });
    if (!claimed[0]) throw new ConflictError("Invitation is no longer valid");

    try {
      await tx.insert(memberships).values({
        id: createAppId(),
        businessId: invitation.businessId,
        userId,
        role: invitation.role,
        status: "active",
        createdAt: now,
        updatedAt: now,
      });
    } catch (error) {
      // A previously removed member still has a unique membership row. Report
      // a conflict instead of leaking the raw database constraint.
      if (isUniqueViolation(error)) throw new ConflictError("User is already a member");
      throw error;
    }
    await insertAuditLog(tx, {
      businessId: invitation.businessId,
      actorId: userId,
      actorType: "user",
      action: "membership.accepted",
      resourceType: "membership_invitation",
      resourceId: invitation.id,
      metadata: { role: invitation.role },
    });

    const businessRows = await tx
      .select({ publicId: businesses.publicId })
      .from(businesses)
      .where(eq(businesses.id, invitation.businessId))
      .limit(1);
    if (!businessRows[0]) throw new NotFoundError("Business not found");
    return {
      business_public_id: businessRows[0].publicId,
      role: invitation.role,
    };
  });
}

export async function removeMember(
  deps: MembershipDependencies,
  identity: AuthIdentity,
  businessPublicId: string,
  userPublicId: string,
) {
  const tenant = await authorizeTenant(deps.db, identity, businessPublicId, {
    statuses: ["active"],
    permission: "remove_members",
  });
  requireSessionActor(identity, tenant);
  const target = await findTargetMembership(deps.db, tenant.businessId, userPublicId);
  if (target.membership.role === "owner") {
    if (tenant.role !== "owner") throw new ForbiddenError("Owners cannot be removed by admins");
    const ownerRows = await deps.db
      .select({ value: count() })
      .from(memberships)
      .where(
        and(
          eq(memberships.businessId, tenant.businessId),
          eq(memberships.role, "owner"),
          eq(memberships.status, "active"),
        ),
      );
    if ((ownerRows[0]?.value ?? 0) <= 1) {
      throw new ConflictError("The last owner cannot be removed");
    }
  }

  await deps.db.transaction(async (tx) => {
    await tx
      .update(memberships)
      .set({ status: "inactive", updatedAt: nowUtc() })
      .where(eq(memberships.id, target.membership.id));
    const actor = tenantAuditActor(tenant);
    await insertAuditLog(tx, {
      businessId: tenant.businessId,
      actorId: actor.actorId,
      actorType: actor.actorType,
      action: "membership.removed",
      resourceType: "membership",
      resourceId: target.user.publicId,
      metadata: { role: target.membership.role },
    });
  });

  return { user_public_id: target.user.publicId, status: "inactive" as const };
}

export async function changeMemberRole(
  deps: MembershipDependencies,
  identity: AuthIdentity,
  businessPublicId: string,
  userPublicId: string,
  role: BusinessRole,
) {
  const tenant = await authorizeTenant(deps.db, identity, businessPublicId, {
    statuses: ["active"],
    permission: "change_roles",
  });
  requireSessionActor(identity, tenant);
  if (role === "owner") {
    throw new ValidationError("Use ownership transfer to assign an owner");
  }
  const target = await findTargetMembership(deps.db, tenant.businessId, userPublicId);
  if (target.membership.role === "owner") {
    throw new ForbiddenError("Owner roles can only change through ownership transfer");
  }

  await deps.db.transaction(async (tx) => {
    await tx
      .update(memberships)
      .set({ role, updatedAt: nowUtc() })
      .where(eq(memberships.id, target.membership.id));
    const actor = tenantAuditActor(tenant);
    await insertAuditLog(tx, {
      businessId: tenant.businessId,
      actorId: actor.actorId,
      actorType: actor.actorType,
      action: "membership.role_changed",
      resourceType: "membership",
      resourceId: target.user.publicId,
      metadata: { from_role: target.membership.role, to_role: role },
    });
  });

  return { user_public_id: target.user.publicId, role };
}

export async function transferOwnership(
  deps: MembershipDependencies,
  identity: AuthIdentity,
  businessPublicId: string,
  userPublicId: string,
) {
  const tenant = await authorizeTenant(deps.db, identity, businessPublicId, {
    statuses: ["active"],
    permission: "transfer_ownership",
  });
  requireSessionActor(identity, tenant);
  const target = await findTargetMembership(deps.db, tenant.businessId, userPublicId);
  if (target.membership.role === "owner") {
    throw new ConflictError("That member is already the owner");
  }

  await deps.db.transaction(async (tx) => {
    const ownerRows = await tx
      .select({ id: memberships.id })
      .from(memberships)
      .where(
        and(
          eq(memberships.businessId, tenant.businessId),
          eq(memberships.userId, tenant.userId),
          eq(memberships.role, "owner"),
          eq(memberships.status, "active"),
        ),
      )
      .limit(1);
    const owner = ownerRows[0];
    if (!owner) throw new ForbiddenError("Only the current owner can transfer ownership");

    const now = nowUtc();
    await tx
      .update(memberships)
      .set({ role: "admin", updatedAt: now })
      .where(eq(memberships.id, owner.id));
    await tx
      .update(memberships)
      .set({ role: "owner", updatedAt: now })
      .where(eq(memberships.id, target.membership.id));
    const actor = tenantAuditActor(tenant);
    await insertAuditLog(tx, {
      businessId: tenant.businessId,
      actorId: actor.actorId,
      actorType: actor.actorType,
      action: "membership.ownership_transferred",
      resourceType: "membership",
      resourceId: target.user.publicId,
      metadata: { previous_owner: tenant.userId },
    });
  });

  return { user_public_id: target.user.publicId, role: "owner" as const };
}
