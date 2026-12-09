import type { Db } from "@payrail/database";
import { apiKeys, businesses } from "@payrail/database";
import type { NextFunction, Request, Response } from "express";
import { UnauthorizedError, nowUtc } from "@payrail/shared";
import { and, eq, gt, isNull, or } from "drizzle-orm";
import { hashToken } from "../modules/identity/tokens";

const API_KEY_PATTERN = /^prk_[A-Za-z0-9]{8}\.[A-Za-z0-9_-]{40,}$/;

function readApiKey(req: Request): string | undefined {
  const authorization = req.get("authorization");
  if (authorization) {
    const match = /^Bearer\s+(.+)$/i.exec(authorization.trim());
    return match?.[1]?.trim();
  }
  return req.get("x-api-key")?.trim();
}

/**
 * Company API-key authentication is independent of browser sessions and CSRF.
 * A supplied key is authoritative: an invalid, revoked or expired key fails
 * instead of falling back to a session cookie.
 */
export function createApiKeyAuth(db: Db) {
  return async (req: Request, _res: Response, next: NextFunction): Promise<void> => {
    try {
      const token = readApiKey(req);
      if (!token) {
        next();
        return;
      }
      if (!API_KEY_PATTERN.test(token)) throw new UnauthorizedError("Invalid API key");

      const now = nowUtc();
      const rows = await db
        .select({ key: apiKeys, business: businesses })
        .from(apiKeys)
        .innerJoin(businesses, eq(businesses.id, apiKeys.businessId))
        .where(
          and(
            eq(apiKeys.keyHash, hashToken(token)),
            isNull(apiKeys.revokedAt),
            or(isNull(apiKeys.expiresAt), gt(apiKeys.expiresAt, now)),
            eq(businesses.status, "active"),
          ),
        )
        .limit(1);
      const row = rows[0];
      if (!row) throw new UnauthorizedError("Invalid API key");

      await db
        .update(apiKeys)
        .set({ lastUsedAt: now })
        .where(and(eq(apiKeys.id, row.key.id), isNull(apiKeys.revokedAt)));

      req.auth = {
        id: row.key.id,
        userId: row.key.createdByUserId ?? row.key.id,
        userPublicId: "",
        email: "",
        emailVerifiedAt: null,
        businessId: row.business.id,
        businessPublicId: row.business.publicId,
        authMethod: "api_key",
        isPlatformAdmin: false,
        apiKeyId: row.key.id,
        apiKeyPublicId: row.key.publicId,
      };
      next();
    } catch (error) {
      next(error);
    }
  };
}
