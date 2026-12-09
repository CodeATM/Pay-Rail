import { envSchema } from "@payrail/config";
import type { IEmailEventBody } from "@payrail/email-contracts";
import {
  emailVerificationTokens,
  passwordResetTokens,
  profiles,
  sessions,
  users,
  type Db,
} from "@payrail/database";
import { CsrfError, UnauthorizedError, ValidationError } from "@payrail/shared";
import { describe, expect, it, vi } from "vitest";

import { createV1AuthController } from "../apps/api/src/controllers/v1/auth.controller";
import {
  confirmEmailVerification,
  confirmPasswordReset,
  requestPasswordReset,
} from "../apps/api/src/modules/auth/auth.service";
import type { EmailPublisher } from "@payrail/email-contracts";
import { verifyPassword } from "../apps/api/src/modules/identity/password";
import { rotateSession } from "../apps/api/src/modules/identity/session.service";
import {
  createOpaqueToken,
  createVerificationCode,
  hashToken,
  hashVerificationCode,
} from "../apps/api/src/modules/identity/tokens";

const env = envSchema.parse({
  NODE_ENV: "test",
  SESSION_MAX_AGE_DAYS: 7,
  SESSION_IDLE_MINUTES: 30,
  PASSWORD_RESET_TTL_MINUTES: 15,
});

interface MockChain {
  from(table: unknown): MockChain;
  where(value: unknown): MockChain;
  values(values: Record<string, unknown>): MockChain;
  set(values: Record<string, unknown>): MockChain;
  onConflictDoNothing(): Promise<void>;
  limit(): Promise<unknown[]>;
  returning(): Promise<unknown[]>;
}

interface CapturedWrite {
  table: unknown;
  values: Record<string, unknown>;
}

interface MockDbOptions {
  selectRows?: Map<unknown, unknown[]>;
  updateReturning?: (table: unknown, call: number) => unknown[];
}

function createChain(returnRows: unknown[]): MockChain {
  const chain = {} as MockChain;
  chain.from = vi.fn(() => chain);
  chain.where = vi.fn(() => chain);
  chain.values = vi.fn(() => chain);
  chain.set = vi.fn(() => chain);
  chain.onConflictDoNothing = vi.fn(async () => undefined);
  chain.limit = vi.fn(async () => returnRows);
  chain.returning = vi.fn(async () => returnRows);
  return chain;
}

function createMockDb(options: MockDbOptions = {}) {
  const inserts: CapturedWrite[] = [];
  const updates: CapturedWrite[] = [];
  const updateCounts = new Map<unknown, number>();

  const db = {
    transaction: vi.fn(async (fn: (tx: Db) => Promise<unknown>) => {
      const insertMark = inserts.length;
      const updateMark = updates.length;
      try {
        return await fn(db as unknown as Db);
      } catch (error) {
        inserts.length = insertMark;
        updates.length = updateMark;
        throw error;
      }
    }),
    select: vi.fn(() => {
      let rows: unknown[] = [];
      const chain = createChain([]);
      chain.from = vi.fn((table: unknown) => {
        rows = options.selectRows?.get(table) ?? [];
        chain.limit = vi.fn(async () => rows);
        return chain;
      });
      return chain;
    }),
    insert: vi.fn((table: unknown) => {
      const chain = createChain([]);
      chain.values = vi.fn((values: Record<string, unknown>) => {
        inserts.push({ table, values });
        return chain;
      });
      return chain;
    }),
    update: vi.fn((table: unknown) => {
      const call = (updateCounts.get(table) ?? 0) + 1;
      updateCounts.set(table, call);
      const chain = createChain(options.updateReturning?.(table, call) ?? []);
      chain.set = vi.fn((values: Record<string, unknown>) => {
        updates.push({ table, values });
        return chain;
      });
      return chain;
    }),
  };

  return { db: db as unknown as Db, inserts, updates };
}

function writesFor(writes: CapturedWrite[], table: unknown): Record<string, unknown>[] {
  return writes.filter((write) => write.table === table).map((write) => write.values);
}

function makeSession(
  overrides: Partial<typeof sessions.$inferSelect> = {},
): typeof sessions.$inferSelect {
  const now = new Date();
  const later = new Date(now.getTime() + 60 * 60 * 1000);
  const token = createOpaqueToken(32);
  return {
    id: "ses_test",
    userId: "usr_test",
    businessId: null,
    tokenHash: token.tokenHash,
    csrfTokenHash: token.tokenHash,
    createdAt: now,
    lastSeenAt: now,
    expiresAt: later,
    idleExpiresAt: later,
    revokedAt: null,
    rotatedAt: null,
    replacedBySessionId: null,
    userAgent: null,
    ipAddress: null,
    ...overrides,
  };
}

function rotationDb(overrides: Partial<typeof sessions.$inferSelect> = {}, claim = true) {
  const sessionToken = createOpaqueToken(32);
  const csrf = createOpaqueToken(32);
  const session = makeSession({
    tokenHash: sessionToken.tokenHash,
    csrfTokenHash: csrf.tokenHash,
    ...overrides,
  });
  const mock = createMockDb({
    selectRows: new Map<unknown, unknown[]>([
      [sessions, [session]],
      [users, [{ id: session.userId, isActive: true }]],
    ]),
    updateReturning: (table) => (table === sessions && claim ? [{ id: session.id }] : []),
  });
  return { ...mock, session, sessionToken, csrf };
}

function emailPublisherMock() {
  const publish = vi.fn(async (_event: IEmailEventBody) => undefined);
  return { publisher: { publish } as EmailPublisher, publish };
}

function resetEventFrom(publish: ReturnType<typeof vi.fn>): IEmailEventBody<"auth.password_reset"> {
  const event = publish.mock.calls[0]?.[0] as IEmailEventBody | undefined;
  if (!event || event.templateType !== "auth.password_reset") {
    throw new Error("expected a password reset email event");
  }
  return event;
}

describe("refresh token rotation", () => {
  it("creates a replacement session, preserves absolute expiry, and rotates the old session", async () => {
    const { db, inserts, updates, session, sessionToken, csrf } = rotationDb();

    const result = await rotateSession(db, env, {
      sessionToken: sessionToken.token,
      csrfHeader: csrf.token,
      csrfCookie: csrf.token,
    });

    expect(result.sessionId).not.toBe(session.id);
    expect(result.sessionToken).not.toBe(sessionToken.token);
    expect(result.expiresAt).toBe(session.expiresAt);

    const inserted = writesFor(inserts, sessions);
    expect(inserted).toHaveLength(1);
    expect(inserted[0]).toMatchObject({
      id: result.sessionId,
      userId: session.userId,
      tokenHash: hashToken(result.sessionToken),
      csrfTokenHash: hashToken(result.csrfToken),
      expiresAt: session.expiresAt,
    });
    expect((inserted[0]?.idleExpiresAt as Date).getTime()).toBeLessThanOrEqual(
      session.expiresAt.getTime(),
    );

    const rotated = writesFor(updates, sessions);
    expect(rotated).toHaveLength(1);
    expect(rotated[0]).toMatchObject({
      revokedAt: expect.any(Date),
      rotatedAt: expect.any(Date),
      replacedBySessionId: result.sessionId,
    });
  });

  it("rejects expired, revoked and previously rotated sessions", async () => {
    const expired = rotationDb({ expiresAt: new Date(Date.now() - 1000) });
    await expect(
      rotateSession(expired.db, env, {
        sessionToken: expired.sessionToken.token,
        csrfHeader: expired.csrf.token,
        csrfCookie: expired.csrf.token,
      }),
    ).rejects.toBeInstanceOf(UnauthorizedError);
    expect(expired.inserts).toHaveLength(0);

    const revoked = rotationDb({ revokedAt: new Date() });
    await expect(
      rotateSession(revoked.db, env, {
        sessionToken: revoked.sessionToken.token,
        csrfHeader: revoked.csrf.token,
        csrfCookie: revoked.csrf.token,
      }),
    ).rejects.toBeInstanceOf(UnauthorizedError);
    expect(revoked.inserts).toHaveLength(0);

    const rotated = rotationDb({ rotatedAt: new Date() });
    await expect(
      rotateSession(rotated.db, env, {
        sessionToken: rotated.sessionToken.token,
        csrfHeader: rotated.csrf.token,
        csrfCookie: rotated.csrf.token,
      }),
    ).rejects.toBeInstanceOf(UnauthorizedError);
    expect(rotated.inserts).toHaveLength(0);
  });

  it("enforces the CSRF cookie/header and session binding", async () => {
    const missing = rotationDb();
    await expect(
      rotateSession(missing.db, env, {
        sessionToken: missing.sessionToken.token,
        csrfHeader: missing.csrf.token,
      }),
    ).rejects.toBeInstanceOf(CsrfError);

    const mismatch = rotationDb();
    await expect(
      rotateSession(mismatch.db, env, {
        sessionToken: mismatch.sessionToken.token,
        csrfHeader: mismatch.csrf.token,
        csrfCookie: "different-csrf-value",
      }),
    ).rejects.toBeInstanceOf(CsrfError);

    const unbound = rotationDb();
    await expect(
      rotateSession(unbound.db, env, {
        sessionToken: unbound.sessionToken.token,
        csrfHeader: createOpaqueToken(32).token,
        csrfCookie: createOpaqueToken(32).token,
      }),
    ).rejects.toBeInstanceOf(CsrfError);
  });

  it("allows only one concurrent refresh and rolls back the losing replacement", async () => {
    const { db, inserts, updates, sessionToken, csrf } = rotationDb({}, false);

    await expect(
      rotateSession(db, env, {
        sessionToken: sessionToken.token,
        csrfHeader: csrf.token,
        csrfCookie: csrf.token,
      }),
    ).rejects.toBeInstanceOf(UnauthorizedError);

    expect(updates).toHaveLength(0);
    expect(inserts).toHaveLength(0);
  });

  it("replaces both auth cookies in the HTTP response", async () => {
    const { db, sessionToken, csrf } = rotationDb();
    const controller = createV1AuthController(db, env);
    const req = {
      body: {},
      requestId: "req_test",
      headers: {
        cookie: `${env.SESSION_COOKIE_NAME}=${sessionToken.token}; ${env.CSRF_COOKIE_NAME}=${csrf.token}`,
      },
      get: (name: string) =>
        name.toLowerCase() === "x-csrf-token" ? csrf.token : "vitest-agent",
      ip: "127.0.0.1",
    };
    const res = {
      cookie: vi.fn(),
      status: vi.fn(),
      json: vi.fn(),
    };
    Object.assign(res, { status: vi.fn(() => res), json: vi.fn(() => res) });
    const next = vi.fn();

    await controller.refresh(req as never, res as never, next);

    expect(next).not.toHaveBeenCalled();
    const cookies = res.cookie.mock.calls;
    expect(cookies.map((call) => call[0])).toEqual([
      env.SESSION_COOKIE_NAME,
      env.CSRF_COOKIE_NAME,
    ]);
    expect(cookies[0]?.[1]).not.toBe(sessionToken.token);
    expect(cookies[0]?.[2]).toMatchObject({ httpOnly: true, sameSite: "lax" });
    expect(cookies[1]?.[2]).toMatchObject({ httpOnly: false });

    const body = res.json.mock.calls[0]?.[0] as
      | { data?: Record<string, unknown> }
      | undefined;
    expect(body?.data?.csrf_token).toEqual(expect.any(String));
    expect(JSON.stringify(body)).not.toContain(sessionToken.token);
  });
});

describe("email verification", () => {
  it("accepts a 7-character code case-insensitively and consumes it", async () => {
    const code = createVerificationCode();
    expect(code.token).toMatch(/^[A-Z0-9]{7}$/);

    const tokenRow = {
      id: "evt_test",
      userId: "usr_test",
      tokenHash: code.tokenHash,
      expiresAt: new Date(Date.now() + 60 * 1000),
      usedAt: null,
      createdAt: new Date(),
    };
    const user = { id: "usr_test", email: "User@Example.com", emailVerifiedAt: null };
    const { db, updates } = createMockDb({
      selectRows: new Map<unknown, unknown[]>([
        [emailVerificationTokens, [tokenRow]],
        [users, [user]],
      ]),
    });

    await expect(
      confirmEmailVerification(db, {
        email: " user@example.com ",
        token: ` ${code.token.toLowerCase()} `,
      }),
    ).resolves.toEqual({ verified: true });
    expect(writesFor(updates, emailVerificationTokens)[0]?.usedAt).toBeInstanceOf(Date);
    expect(writesFor(updates, users)[0]?.emailVerifiedAt).toBeInstanceOf(Date);
  });

  it("rejects a code that belongs to a different user", async () => {
    const code = createVerificationCode();
    const tokenRow = {
      id: "evt_test",
      userId: "usr_other",
      tokenHash: code.tokenHash,
      expiresAt: new Date(Date.now() + 60 * 1000),
      usedAt: null,
      createdAt: new Date(),
    };
    const user = { id: "usr_test", email: "user@example.com", emailVerifiedAt: null };
    const { db, updates } = createMockDb({
      selectRows: new Map<unknown, unknown[]>([
        [emailVerificationTokens, [tokenRow]],
        [users, [user]],
      ]),
    });

    await expect(
      confirmEmailVerification(db, { email: user.email, token: code.token }),
    ).rejects.toBeInstanceOf(ValidationError);
    expect(updates).toHaveLength(0);
  });
});

describe("password reset", () => {
  it("stores only a token hash and publishes the password-reset email", async () => {
    const user = {
      id: "usr_test",
      email: "User@Example.com",
      passwordHash: "old-hash",
      emailVerifiedAt: new Date(),
      isActive: true,
      createdAt: new Date(),
      updatedAt: new Date(),
    };
    const { db, inserts, updates } = createMockDb({
      selectRows: new Map<unknown, unknown[]>([
        [users, [user]],
        [profiles, []],
      ]),
    });

    const { publisher, publish } = emailPublisherMock();
    const result = await requestPasswordReset(
      db,
      env,
      { email: " User@Example.com " },
      publisher,
    );

    expect(result).toEqual({ accepted: true });
    const tokenRow = writesFor(inserts, passwordResetTokens)[0];
    expect(tokenRow?.tokenHash).toMatch(/^[a-f0-9]{64}$/);
    expect(tokenRow?.userId).toBe(user.id);

    const invalidated = writesFor(updates, passwordResetTokens);
    expect(invalidated).toHaveLength(1);
    expect(invalidated[0]?.usedAt).toBeInstanceOf(Date);

    expect(publish).toHaveBeenCalledTimes(1);
    const event = resetEventFrom(publish);
    expect(event.recipients[0]?.email).toBe("user@example.com");
    expect(event.liveMode).toBe(false);
    expect(event.data.resetToken).toMatch(/^[A-Z0-9]{7}$/);
    expect(hashVerificationCode(event.data.resetToken)).toBe(tokenRow?.tokenHash);
  });

  it("returns the same generic result for an unknown email and writes nothing", async () => {
    const { db, inserts } = createMockDb({
      selectRows: new Map<unknown, unknown[]>([[users, []]]),
    });
    const { publisher, publish } = emailPublisherMock();

    await expect(
      requestPasswordReset(db, env, { email: "nobody@example.com" }, publisher),
    ).resolves.toEqual({
      accepted: true,
    });
    expect(inserts).toHaveLength(0);
    expect(publish).not.toHaveBeenCalled();
  });

  it("updates the password with Argon2id, consumes the token, and revokes sessions", async () => {
    const reset = createVerificationCode();
    const resetToken = {
      id: "prt_test",
      userId: "usr_test",
      tokenHash: reset.tokenHash,
      expiresAt: new Date(Date.now() + 60 * 1000),
      usedAt: null,
      createdAt: new Date(),
    };
    const user = {
      id: "usr_test",
      email: "user@example.com",
      passwordHash: "old-hash",
      emailVerifiedAt: new Date(),
      isActive: true,
      createdAt: new Date(),
      updatedAt: new Date(),
    };
    const { db, updates } = createMockDb({
      selectRows: new Map<unknown, unknown[]>([
        [passwordResetTokens, [resetToken]],
        [users, [user]],
      ]),
      updateReturning: (table) => (table === passwordResetTokens ? [{ id: resetToken.id }] : []),
    });

    await expect(
      confirmPasswordReset(db, { token: reset.token.toLowerCase(), password: "new-password-123" }),
    ).resolves.toEqual({ reset: true });

    const passwordUpdate = writesFor(updates, users)[0];
    const passwordHash = String(passwordUpdate?.passwordHash);
    expect(passwordHash).toMatch(/^\$argon2id\$/);
    await expect(verifyPassword(passwordHash, "new-password-123")).resolves.toBe(true);

    expect(writesFor(updates, passwordResetTokens)[0]?.usedAt).toBeInstanceOf(Date);
    expect(writesFor(updates, sessions)[0]?.revokedAt).toBeInstanceOf(Date);
  });

  it("rejects invalid, expired and already consumed tokens", async () => {
    const reset = createVerificationCode();
    const baseToken = {
      id: "prt_test",
      userId: "usr_test",
      tokenHash: reset.tokenHash,
      expiresAt: new Date(Date.now() + 60 * 1000),
      usedAt: null,
      createdAt: new Date(),
    };
    const user = { id: "usr_test", isActive: true };

    const invalid = createMockDb();
    await expect(
      confirmPasswordReset(invalid.db, { token: reset.token, password: "new-password-123" }),
    ).rejects.toBeInstanceOf(ValidationError);

    const expired = createMockDb({
      selectRows: new Map<unknown, unknown[]>([
        [passwordResetTokens, [{ ...baseToken, expiresAt: new Date(Date.now() - 1000) }]],
      ]),
    });
    await expect(
      confirmPasswordReset(expired.db, { token: reset.token, password: "new-password-123" }),
    ).rejects.toBeInstanceOf(ValidationError);

    const consumed = createMockDb({
      selectRows: new Map<unknown, unknown[]>([
        [passwordResetTokens, [{ ...baseToken, usedAt: new Date() }]],
        [users, [user]],
      ]),
    });
    await expect(
      confirmPasswordReset(consumed.db, { token: reset.token, password: "new-password-123" }),
    ).rejects.toBeInstanceOf(ValidationError);
  });

  it("publishes a complete typed email event directly", async () => {
    const user = {
      id: "usr_test",
      email: "user@example.com",
      passwordHash: "old-hash",
      emailVerifiedAt: new Date(),
      isActive: true,
      createdAt: new Date(),
      updatedAt: new Date(),
    };
    const { db } = createMockDb({
      selectRows: new Map<unknown, unknown[]>([
        [users, [user]],
        [profiles, []],
      ]),
    });
    const { publisher, publish } = emailPublisherMock();

    await requestPasswordReset(db, env, { email: user.email }, publisher);

    const event = resetEventFrom(publish);
    expect(event.version).toBe(1);
    expect(event.templateType).toBe("auth.password_reset");
    expect(event.eventId).toEqual(expect.any(String));
    expect(event.data.resetToken).toEqual(expect.any(String));
    expect(event.subject).toBe("Reset your PayRail password");
  });
});
