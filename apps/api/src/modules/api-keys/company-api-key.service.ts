import type { Env } from "@payrail/config";
import type { Db } from "@payrail/database";
import {
  PUBLIC_ID_INSERT_ATTEMPTS,
  apiKeys,
  isPublicIdConflict,
  users,
} from "@payrail/database";
import {
  ConflictError,
  ForbiddenError,
  NotFoundError,
  createId,
  createPublicId,
  nowUtc,
  randomToken,
} from "@payrail/shared";
import { and, eq } from "drizzle-orm";
import { insertAuditLog } from "../audit/audit.service";
import { hashToken } from "../identity/tokens";
import {
  authorizeTenant,
  type AuthIdentity,
} from "../tenancy/tenant.service";

export interface CompanyApiKeyDependencies {
  db: Db;
  env: Env;
}

type ApiKeyRow = typeof apiKeys.$inferSelect;

export interface PublicApiKey {
  public_id: string;
  name: string;
  key_prefix: string;
  created_by: string | null;
  expires_at: Date | null;
  last_used_at: Date | null;
  revoked_at: Date | null;
  rotated_at: Date | null;
  created_at: Date;
}

async function toPublicKey(db: Db, row: ApiKeyRow): Promise<PublicApiKey> {
  let createdBy: string | null = null;
  if (row.createdByUserId) {
    const rows = await db
      .select({ publicId: users.publicId })
      .from(users)
      .where(eq(users.id, row.createdByUserId))
      .limit(1);
    createdBy = rows[0]?.publicId ?? null;
  }
  return {
    public_id: row.publicId,
    name: row.name,
    key_prefix: row.keyPrefix,
    created_by: createdBy,
    expires_at: row.expiresAt,
    last_used_at: row.lastUsedAt,
    revoked_at: row.revokedAt,
    rotated_at: row.rotatedAt,
    created_at: row.createdAt,
  };
}

function keyMaterial() {
  const publicId = createPublicId();
  // `prk_` + eight non-secret characters identifies the key without revealing it.
  const keyPrefix = `prk_${publicId.toLowerCase()}${createPublicId().slice(0, 1).toLowerCase()}`;
  const token = `${keyPrefix}.${randomToken(32)}`;
  return { publicId, keyPrefix, token, tokenHash: hashToken(token) };
}

async function findKey(db: Db, businessId: string, publicId: string) {
  const rows = await db
    .select()
    .from(apiKeys)
    .where(and(eq(apiKeys.businessId, businessId), eq(apiKeys.publicId, publicId)))
    .limit(1);
  const row = rows[0];
  if (!row) throw new NotFoundError("API key not found");
  return row;
}

async function requireSession(identity: AuthIdentity): Promise<void> {
  if (identity.authMethod !== "session") {
    throw new ForbiddenError("API key management requires a user session");
  }
}

export async function listCompanyApiKeys(
  deps: CompanyApiKeyDependencies,
  identity: AuthIdentity,
  businessPublicId: string,
): Promise<{ api_keys: PublicApiKey[] }> {
  const tenant = await authorizeTenant(deps.db, identity, businessPublicId, {
    permission: "manage_api_keys",
  });
  await requireSession(identity);
  const rows = await deps.db
    .select()
    .from(apiKeys)
    .where(eq(apiKeys.businessId, tenant.businessId));
  return {
    api_keys: await Promise.all(
      rows
        .filter((row) => !row.revokedAt)
        .sort((a, b) => b.createdAt.getTime() - a.createdAt.getTime())
        .map((row) => toPublicKey(deps.db, row)),
    ),
  };
}

export async function createCompanyApiKey(
  deps: CompanyApiKeyDependencies,
  identity: AuthIdentity,
  businessPublicId: string,
  input: { name: string },
): Promise<{ api_key: PublicApiKey; token: string }> {
  const tenant = await authorizeTenant(deps.db, identity, businessPublicId, {
    permission: "manage_api_keys",
  });
  await requireSession(identity);

  const now = nowUtc();
  const expiresAt = new Date(
    now.getTime() + deps.env.COMPANY_API_KEY_TTL_DAYS * 24 * 60 * 60 * 1000,
  );

  for (let attempt = 0; attempt < PUBLIC_ID_INSERT_ATTEMPTS; attempt += 1) {
    const material = keyMaterial();
    const id = createId("apiKey");
    try {
      await deps.db.transaction(async (tx) => {
        await tx.insert(apiKeys).values({
          id,
          publicId: material.publicId,
          businessId: tenant.businessId,
          name: input.name.trim(),
          keyPrefix: material.keyPrefix,
          keyHash: material.tokenHash,
          createdByUserId: identity.userId,
          expiresAt,
          lastUsedAt: null,
          revokedAt: null,
          rotatedAt: null,
          createdAt: now,
        });
        await insertAuditLog(tx, {
          businessId: tenant.businessId,
          actorId: identity.userId,
          actorType: "user",
          action: "api_key.created",
          resourceType: "api_key",
          resourceId: material.publicId,
          metadata: { name: input.name.trim(), expires_at: expiresAt.toISOString() },
        });
      });
      const row = await findKey(deps.db, tenant.businessId, material.publicId);
      // The plaintext is returned exactly once, here. It is never persisted.
      return { api_key: await toPublicKey(deps.db, row), token: material.token };
    } catch (error) {
      if (!isPublicIdConflict(error, "api_keys_public_id_uq")) throw error;
      if (attempt === PUBLIC_ID_INSERT_ATTEMPTS - 1) throw error;
    }
  }

  throw new ConflictError("Unable to create a unique API key");
}

export async function revokeCompanyApiKey(
  deps: CompanyApiKeyDependencies,
  identity: AuthIdentity,
  businessPublicId: string,
  apiKeyPublicId: string,
): Promise<{ api_key: PublicApiKey }> {
  const tenant = await authorizeTenant(deps.db, identity, businessPublicId, {
    // Revocation is a safety action and stays available during suspension.
    statuses: ["pending", "active", "suspended", "rejected"],
    permission: "manage_api_keys",
  });
  await requireSession(identity);
  const key = await findKey(deps.db, tenant.businessId, apiKeyPublicId);
  if (key.revokedAt) throw new ConflictError("API key is already revoked");

  const now = nowUtc();
  await deps.db.transaction(async (tx) => {
    await tx
      .update(apiKeys)
      .set({ revokedAt: now })
      .where(and(eq(apiKeys.id, key.id), eq(apiKeys.businessId, tenant.businessId)));
    await insertAuditLog(tx, {
      businessId: tenant.businessId,
      actorId: identity.userId,
      actorType: "user",
      action: "api_key.revoked",
      resourceType: "api_key",
      resourceId: key.publicId,
      metadata: { previous_status: "active" },
    });
  });

  const updated = await findKey(deps.db, tenant.businessId, apiKeyPublicId);
  return { api_key: await toPublicKey(deps.db, updated) };
}

export async function rotateCompanyApiKey(
  deps: CompanyApiKeyDependencies,
  identity: AuthIdentity,
  businessPublicId: string,
  apiKeyPublicId: string,
): Promise<{ api_key: PublicApiKey; token: string }> {
  const tenant = await authorizeTenant(deps.db, identity, businessPublicId, {
    permission: "manage_api_keys",
  });
  await requireSession(identity);
  const current = await findKey(deps.db, tenant.businessId, apiKeyPublicId);
  if (current.revokedAt) throw new ConflictError("Revoked API keys cannot be rotated");

  const now = nowUtc();
  const expiresAt = new Date(
    now.getTime() + deps.env.COMPANY_API_KEY_TTL_DAYS * 24 * 60 * 60 * 1000,
  );

  for (let attempt = 0; attempt < PUBLIC_ID_INSERT_ATTEMPTS; attempt += 1) {
    const material = keyMaterial();
    const id = createId("apiKey");
    try {
      await deps.db.transaction(async (tx) => {
        await tx
          .update(apiKeys)
          .set({ revokedAt: now, rotatedAt: now })
          .where(
            and(
              eq(apiKeys.id, current.id),
              eq(apiKeys.businessId, tenant.businessId),
              eq(apiKeys.publicId, current.publicId),
            ),
          );
        await tx.insert(apiKeys).values({
          id,
          publicId: material.publicId,
          businessId: tenant.businessId,
          name: current.name,
          keyPrefix: material.keyPrefix,
          keyHash: material.tokenHash,
          createdByUserId: identity.userId,
          expiresAt,
          lastUsedAt: null,
          revokedAt: null,
          rotatedAt: null,
          createdAt: now,
        });
        await insertAuditLog(tx, {
          businessId: tenant.businessId,
          actorId: identity.userId,
          actorType: "user",
          action: "api_key.rotated",
          resourceType: "api_key",
          resourceId: material.publicId,
          metadata: { previous_public_id: current.publicId },
        });
      });
      const row = await findKey(deps.db, tenant.businessId, material.publicId);
      return { api_key: await toPublicKey(deps.db, row), token: material.token };
    } catch (error) {
      if (!isPublicIdConflict(error, "api_keys_public_id_uq")) throw error;
      if (attempt === PUBLIC_ID_INSERT_ATTEMPTS - 1) throw error;
    }
  }

  throw new ConflictError("Unable to create a unique rotated API key");
}
