import { envSchema } from "@payrail/config";
import type { Db } from "@payrail/database";
import {
  ForbiddenError,
  UnauthorizedError,
  safeEqualText,
} from "@payrail/shared";
import type { NextFunction, Request, Response } from "express";
import request from "supertest";
import { describe, expect, it, vi } from "vitest";

import { createApp } from "../apps/api/src/app";
import { createCsrfProtection } from "../apps/api/src/middleware/csrf";
import { requirePlatformAdmin } from "../apps/api/src/middleware/session-auth";
import { getCookie } from "../apps/api/src/modules/identity/cookies";
import { TENANT_PERMISSIONS, hasTenantPermission } from "../apps/api/src/modules/tenancy/rbac";
import { hashToken } from "../apps/api/src/modules/identity/tokens";
import { providerRegistry } from "@payrail/providers";

const env = envSchema.parse({
  NODE_ENV: "test",
  CSRF_COOKIE_NAME: "payrail_csrf",
  SESSION_COOKIE_NAME: "payrail_session",
});

function mockRequest(overrides: Record<string, unknown> = {}): Request {
  const headers = (overrides.headers as Record<string, string> | undefined) ?? {};
  return {
    method: "GET",
    headers,
    get(name: string) {
      return headers[name.toLowerCase()] ?? undefined;
    },
    ...overrides,
  } as unknown as Request;
}

describe("Milestone 2 security hardening", () => {
  it("compares arbitrary tokens in constant time", () => {
    expect(safeEqualText("same-token", "same-token")).toBe(true);
    expect(safeEqualText("same-token", "same-tokenX")).toBe(false);
    expect(safeEqualText("short", "short-but-different")).toBe(false);
  });

  it("treats malformed cookie escapes as absent cookies instead of a 500", () => {
    const req = mockRequest({
      headers: { cookie: "payrail_csrf=%E0%A4%A; other=valid" },
    });

    expect(getCookie(req, "payrail_csrf")).toBeUndefined();
    expect(getCookie(req, "other")).toBe("valid");
  });

  it("requires CSRF cookie/header/session binding for browser writes but not API keys", () => {
    const csrf = createCsrfProtection(env);
    const token = "b".repeat(43);
    const sessionAuth = {
      id: "session-1",
      userId: "user-1",
      userPublicId: "USER001",
      email: "owner@example.com",
      emailVerifiedAt: null,
      businessId: null,
      businessPublicId: null,
      authMethod: "session",
      isPlatformAdmin: false,
    };
    const req = mockRequest({
      method: "POST",
      auth: sessionAuth,
      headers: { cookie: `payrail_csrf=${token}`, "x-csrf-token": token },
      sessionCsrfHash: hashToken(token),
    } as Partial<Request>);

    const ok = vi.fn<(error?: unknown) => void>();
    csrf(req, {} as Response, ok as NextFunction);
    expect(ok).toHaveBeenCalledWith();

    const mismatched = mockRequest({
      method: "POST",
      auth: sessionAuth,
      headers: { cookie: `payrail_csrf=${token}`, "x-csrf-token": `${token}X` },
      sessionCsrfHash: hashToken(token),
    } as Partial<Request>);
    const bad = vi.fn<(error?: unknown) => void>();
    csrf(mismatched, {} as Response, bad as NextFunction);
    expect(bad.mock.calls[0]?.[0]).toBeInstanceOf(Error);
    expect((bad.mock.calls[0]?.[0] as { code?: string }).code).toBe("csrf_error");

    const machine = mockRequest({
      method: "POST",
      auth: {
        id: "key-1",
        userId: "key-1",
        userPublicId: "",
        email: "",
        emailVerifiedAt: null,
        businessId: "business-1",
        businessPublicId: "BIZ0001",
        authMethod: "api_key",
        isPlatformAdmin: false,
      },
    });
    const machineNext = vi.fn<(error?: unknown) => void>();
    csrf(machine, {} as Response, machineNext as NextFunction);
    expect(machineNext).toHaveBeenCalledWith();
  });

  it("keeps platform administrator privileges separate from business roles", () => {
    const platformRoute = vi.fn<(error?: unknown) => void>();
    requirePlatformAdmin(
      mockRequest({
        auth: {
          id: "session-1",
          userId: "user-1",
          userPublicId: "USER001",
          email: "owner@example.com",
          emailVerifiedAt: null,
          businessId: "business-1",
          businessPublicId: "BIZ0001",
          authMethod: "session",
          isPlatformAdmin: false,
        },
      }),
      {} as Response,
      platformRoute as NextFunction,
    );
    expect(platformRoute.mock.calls[0]?.[0]).toBeInstanceOf(ForbiddenError);

    const missing = vi.fn<(error?: unknown) => void>();
    requirePlatformAdmin(mockRequest(), {} as Response, missing as NextFunction);
    expect(missing.mock.calls[0]?.[0]).toBeInstanceOf(UnauthorizedError);

    const allowed = vi.fn<(error?: unknown) => void>();
    requirePlatformAdmin(
      mockRequest({
        auth: {
          id: "session-2",
          userId: "admin-1",
          userPublicId: "ADMIN01",
          email: "admin@example.com",
          emailVerifiedAt: null,
          businessId: null,
          businessPublicId: null,
          authMethod: "session",
          isPlatformAdmin: true,
        },
      }),
      {} as Response,
      allowed as NextFunction,
    );
    expect(allowed).toHaveBeenCalledWith();
  });

  it("rate-limits anonymous business requests before authentication", async () => {
    const limitedEnv = envSchema.parse({
      NODE_ENV: "test",
      RATE_LIMIT_MAX: 2,
      RATE_LIMIT_WINDOW_MS: 60_000,
    });
    const app = createApp({
      env: limitedEnv,
      db: {} as Db,
      emailPublisher: { publish: vi.fn(async () => {}) },
      providerRuntime: {
        registry: providerRegistry,
        encryptor: { encrypt: vi.fn(async () => { throw new Error("not used"); }) },
        decryptor: { decrypt: vi.fn(async () => { throw new Error("not used"); }) },
      },
    });

    const first = await request(app).get("/api/v1/businesses");
    const second = await request(app).get("/api/v1/businesses");
    const third = await request(app).get("/api/v1/businesses");

    expect(first.status).toBe(401);
    expect(second.status).toBe(401);
    expect(third.status).toBe(429);
    expect(third.body.error.code).toBe("too_many_requests");
  });

  it("keeps the business-role permission matrix explicit", () => {
    for (const permission of Object.keys(TENANT_PERMISSIONS) as Array<
      keyof typeof TENANT_PERMISSIONS
    >) {
      expect(hasTenantPermission("owner", permission)).toBe(true);
    }
    expect(hasTenantPermission("admin", "transfer_ownership")).toBe(false);
    expect(hasTenantPermission("member", "view_business")).toBe(true);
    expect(hasTenantPermission("member", "view_members")).toBe(false);
    expect(hasTenantPermission("member", "manage_providers")).toBe(false);
  });
});
