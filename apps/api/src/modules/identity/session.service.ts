import type { Env } from "@payrail/config";
import { businesses, profiles, sessions, users, type Db } from "@payrail/database";
import {
  CsrfError,
  UnauthorizedError,
  createAppId,
  nowUtc,
  safeEqualHex,
  safeEqualText,
} from "@payrail/shared";
import { and, eq, gt, isNull } from "drizzle-orm";
import { createOpaqueToken, hashToken } from "./tokens";

export function computeSessionTimes(env: Env, now = nowUtc()) {
  const maxMs = env.SESSION_MAX_AGE_DAYS * 24 * 60 * 60 * 1000;
  const idleMs = env.SESSION_IDLE_MINUTES * 60 * 1000;
  const expiresAt = new Date(now.getTime() + maxMs);
  const idleExpiresAt = new Date(Math.min(now.getTime() + idleMs, expiresAt.getTime()));
  return { expiresAt, idleExpiresAt, lastSeenAt: now };
}

export async function createSession(
  db: Db,
  env: Env,
  input: {
    userId: string;
    businessId?: string | null;
    userAgent?: string | null;
    ipAddress?: string | null;
  },
) {
  const now = nowUtc();
  const { expiresAt, idleExpiresAt, lastSeenAt } = computeSessionTimes(env, now);
  const sessionToken = createOpaqueToken(32);
  const csrfToken = createOpaqueToken(32);
  const id = createAppId();

  await db.insert(sessions).values({
    id,
    userId: input.userId,
    businessId: input.businessId ?? null,
    tokenHash: sessionToken.tokenHash,
    csrfTokenHash: csrfToken.tokenHash,
    createdAt: now,
    lastSeenAt,
    expiresAt,
    idleExpiresAt,
    userAgent: input.userAgent ?? null,
    ipAddress: input.ipAddress ?? null,
  });

  return {
    sessionId: id,
    sessionToken: sessionToken.token,
    csrfToken: csrfToken.token,
    expiresAt,
  };
}

/**
 * Rotate a live session without extending its absolute lifetime. The conditional
 * update is the concurrency guard: exactly one refresh request can claim a
 * session, and losers roll back their replacement session with the transaction.
 */
export async function rotateSession(
  db: Db,
  env: Env,
  input: {
    sessionToken?: string;
    csrfHeader?: string;
    csrfCookie?: string;
    userAgent?: string | null;
    ipAddress?: string | null;
  },
) {
  if (!input.sessionToken) throw new UnauthorizedError("Authentication required");
  if (
    !input.csrfHeader ||
    !input.csrfCookie ||
    !safeEqualText(input.csrfHeader, input.csrfCookie)
  ) {
    throw new CsrfError("Invalid CSRF token");
  }

  const tokenHash = hashToken(input.sessionToken);
  const csrfHash = hashToken(input.csrfHeader);
  const now = nowUtc();

  return db.transaction(async (tx) => {
    const sessionRows = await tx
      .select()
      .from(sessions)
      .where(eq(sessions.tokenHash, tokenHash))
      .limit(1);
    const existing = sessionRows[0];
    if (!existing) throw new UnauthorizedError("Invalid session");

    if (!safeEqualHex(existing.csrfTokenHash, csrfHash)) {
      throw new CsrfError("Invalid CSRF token");
    }
    if (
      existing.revokedAt ||
      existing.rotatedAt ||
      existing.expiresAt <= now ||
      existing.idleExpiresAt <= now
    ) {
      throw new UnauthorizedError("Invalid session");
    }

    const userRows = await tx
      .select({ id: users.id, isActive: users.isActive })
      .from(users)
      .where(eq(users.id, existing.userId))
      .limit(1);
    if (!userRows[0]?.isActive) throw new UnauthorizedError("Invalid session");

    const replacementId = createAppId();
    const sessionToken = createOpaqueToken(32);
    const csrfToken = createOpaqueToken(32);
    const maxIdle = new Date(now.getTime() + env.SESSION_IDLE_MINUTES * 60 * 1000);
    const idleExpiresAt = new Date(Math.min(maxIdle.getTime(), existing.expiresAt.getTime()));

    await tx.insert(sessions).values({
      id: replacementId,
      userId: existing.userId,
      businessId: existing.businessId,
      tokenHash: sessionToken.tokenHash,
      csrfTokenHash: csrfToken.tokenHash,
      createdAt: now,
      lastSeenAt: now,
      expiresAt: existing.expiresAt,
      idleExpiresAt,
      userAgent: input.userAgent ?? existing.userAgent ?? null,
      ipAddress: input.ipAddress ?? existing.ipAddress ?? null,
    });

    const claimed = await tx
      .update(sessions)
      .set({
        revokedAt: now,
        rotatedAt: now,
        replacedBySessionId: replacementId,
      })
      .where(
        and(
          eq(sessions.id, existing.id),
          eq(sessions.tokenHash, tokenHash),
          isNull(sessions.revokedAt),
          isNull(sessions.rotatedAt),
          gt(sessions.expiresAt, now),
          gt(sessions.idleExpiresAt, now),
        ),
      )
      .returning({ id: sessions.id });
    if (!claimed[0]) throw new UnauthorizedError("Invalid session");

    return {
      sessionId: replacementId,
      sessionToken: sessionToken.token,
      csrfToken: csrfToken.token,
      expiresAt: existing.expiresAt,
      userId: existing.userId,
      businessId: existing.businessId,
    };
  });
}

export async function revokeSessionById(db: Db, sessionId: string, now = nowUtc()) {
  await db
    .update(sessions)
    .set({ revokedAt: now })
    .where(and(eq(sessions.id, sessionId), isNull(sessions.revokedAt)));
}

export async function findActiveSessionByToken(db: Db, _env: Env, token: string) {
  const tokenHash = hashToken(token);
  const now = nowUtc();
  const rows = await db
    .select({
      session: sessions,
      user: users,
      profile: profiles,
      business: businesses,
      csrfTokenHash: sessions.csrfTokenHash,
    })
    .from(sessions)
    .innerJoin(users, eq(users.id, sessions.userId))
    .leftJoin(profiles, eq(profiles.userId, users.id))
    .leftJoin(businesses, eq(businesses.id, sessions.businessId))
    .where(eq(sessions.tokenHash, tokenHash))
    .limit(1);

  const row = rows[0];
  if (!row) return null;
  const s = row.session;
  if (s.revokedAt) return null;
  if (s.expiresAt <= now || s.idleExpiresAt <= now) return null;
  if (!row.user.isActive) return null;
  return row;
}

export async function touchSession(
  db: Db,
  env: Env,
  sessionId: string,
  absoluteExpiresAt: Date,
  now = nowUtc(),
) {
  const maxIdle = new Date(now.getTime() + env.SESSION_IDLE_MINUTES * 60 * 1000);
  const idleExpiresAt = new Date(Math.min(maxIdle.getTime(), absoluteExpiresAt.getTime()));
  await db
    .update(sessions)
    .set({ lastSeenAt: now, idleExpiresAt })
    .where(and(eq(sessions.id, sessionId), isNull(sessions.revokedAt)));
}
