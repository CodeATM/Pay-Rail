import type { Env } from "@payrail/config";
import type { Db } from "@payrail/database";
import type { NextFunction, Request, Response } from "express";
import { ForbiddenError, UnauthorizedError } from "@payrail/shared";
import { getCookie } from "../modules/identity/cookies";
import { findActiveSessionByToken, touchSession } from "../modules/identity/session.service";

export function createSessionAuth(db: Db, env: Env) {
  return async (req: Request, _res: Response, next: NextFunction): Promise<void> => {
    try {
      // A valid company API key is authoritative. Never let a browser cookie
      // silently change an API-key principal when both credentials are sent.
      if (req.auth?.authMethod === "api_key") {
        next();
        return;
      }
      const token = getCookie(req, env.SESSION_COOKIE_NAME);
      if (!token) {
        next();
        return;
      }
      const row = await findActiveSessionByToken(db, env, token);
      if (!row) {
        next();
        return;
      }

      const now = new Date();
      await touchSession(db, env, row.session.id, row.session.expiresAt, now);

      req.auth = {
        id: row.session.id,
        userId: row.user.id,
        userPublicId: row.user.publicId,
        email: row.user.email,
        emailVerifiedAt: row.user.emailVerifiedAt ?? null,
        businessId: row.session.businessId ?? null,
        businessPublicId: row.business?.publicId ?? null,
        authMethod: "session",
        isPlatformAdmin: row.user.isPlatformAdmin,
      };
      (req as Request & { sessionCsrfHash?: string }).sessionCsrfHash = row.csrfTokenHash;
      next();
    } catch (error) {
      next(error);
    }
  };
}

export function requireAuth(req: Request, _res: Response, next: NextFunction): void {
  if (!req.auth) {
    next(new UnauthorizedError("Authentication required"));
    return;
  }
  next();
}

/** Platform-wide reviewer privilege; deliberately independent of business roles. */
export function requirePlatformAdmin(req: Request, _res: Response, next: NextFunction): void {
  if (!req.auth) {
    next(new UnauthorizedError("Authentication required"));
    return;
  }
  if (!req.auth.isPlatformAdmin || req.auth.authMethod !== "session") {
    next(new ForbiddenError("Platform administrator access required"));
    return;
  }
  next();
}
