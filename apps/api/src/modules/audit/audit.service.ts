import type { Database } from "@payrail/database";
import { apiKeys, auditLogs, users } from "@payrail/database";
import { createId, isPublicId, normalizePublicId } from "@payrail/shared";
import { desc, eq, inArray } from "drizzle-orm";

type AuditWritable = Pick<Database, "insert">;

export type AuditActorType = "user" | "platform_admin" | "api_key" | "system";

export interface AuditEventInput {
  businessId: string;
  actorId: string;
  action: string;
  resourceType: string;
  resourceId: string;
  actorType?: AuditActorType;
  metadata?: Record<string, unknown>;
}

/**
 * Audit metadata must be built from identifiers and status values only. Never
 * pass API keys, invitation tokens, passwords, session tokens or document
 * contents to this helper.
 */
export async function insertAuditLog(db: AuditWritable, input: AuditEventInput): Promise<void> {
  await db.insert(auditLogs).values({
    id: createId("auditLog"),
    businessId: input.businessId,
    actorType: input.actorType ?? "user",
    actorId: input.actorId,
    action: input.action,
    resourceType: input.resourceType,
    resourceId: input.resourceId,
    metadata: input.metadata ?? null,
    createdAt: new Date(),
  });
}

/**
 * Only public identifiers and small version numbers are safe to expose as a
 * resource handle. Internal ULIDs stay in storage for investigations but are
 * never returned by the tenant-facing listing.
 */
function safeResourceId(value: string): string | null {
  const normalized = normalizePublicId(value);
  if (isPublicId(normalized)) return normalized;
  return /^\d{1,10}$/.test(value.trim()) ? value.trim() : null;
}

/**
 * Tenant-facing audit projection. It deliberately omits the audit row ID,
 * internal actor keys, internal resource keys and free-form metadata so a
 * listing endpoint cannot become a secondary disclosure path for secrets or
 * internal identifiers.
 */
export async function listTenantAudit(db: Database, businessId: string, limit = 100) {
  const rows = await db
    .select()
    .from(auditLogs)
    .where(eq(auditLogs.businessId, businessId))
    .orderBy(desc(auditLogs.createdAt))
    .limit(Math.min(Math.max(limit, 1), 200));

  const userIds = [
    ...new Set(
      rows
        .filter((row) => row.actorType === "user" || row.actorType === "platform_admin")
        .map((row) => row.actorId)
        .filter((id): id is string => !!id),
    ),
  ];
  const apiKeyIds = [
    ...new Set(
      rows
        .filter((row) => row.actorType === "api_key")
        .map((row) => row.actorId)
        .filter((id): id is string => !!id),
    ),
  ];

  const [userRows, apiKeyRows] = await Promise.all([
    userIds.length
      ? db
          .select({ id: users.id, publicId: users.publicId })
          .from(users)
          .where(inArray(users.id, userIds))
      : Promise.resolve([]),
    apiKeyIds.length
      ? db
          .select({ id: apiKeys.id, publicId: apiKeys.publicId })
          .from(apiKeys)
          .where(inArray(apiKeys.id, apiKeyIds))
      : Promise.resolve([]),
  ]);

  const userNames = new Map(userRows.map((row) => [row.id, row.publicId]));
  const keyNames = new Map(apiKeyRows.map((row) => [row.id, row.publicId]));

  return rows.map((row) => ({
    action: row.action,
    actor_type: row.actorType,
    actor_public_id:
      row.actorType === "api_key"
        ? row.actorId
          ? keyNames.get(row.actorId) ?? null
          : null
        : row.actorId
          ? userNames.get(row.actorId) ?? null
          : null,
    resource_type: row.resourceType,
    resource_public_id: row.resourceId ? safeResourceId(row.resourceId) : null,
    created_at: row.createdAt,
  }));
}
