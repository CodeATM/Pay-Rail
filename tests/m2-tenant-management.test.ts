import { envSchema } from "@payrail/config";
import {
  apiKeys,
  auditLogs,
  businessInvitations,
  businesses,
  memberships,
  users,
  type Db,
} from "@payrail/database";
import type { EmailPublisher } from "@payrail/email-contracts";
import {
  ConflictError,
  ForbiddenError,
  NotFoundError,
  UnauthorizedError,
  ValidationError,
} from "@payrail/shared";
import type { NextFunction, Request, Response } from "express";
import { describe, expect, it, vi } from "vitest";

import { createApiKeyAuth } from "../apps/api/src/middleware/api-key-auth";
import {
  createCompanyApiKey,
  listCompanyApiKeys,
  revokeCompanyApiKey,
  rotateCompanyApiKey,
} from "../apps/api/src/modules/api-keys/company-api-key.service";
import { listTenantAudit } from "../apps/api/src/modules/audit/audit.service";
import { createBusiness } from "../apps/api/src/modules/business/business.service";
import { createOpaqueToken, hashToken } from "../apps/api/src/modules/identity/tokens";
import { changeBusinessStatus } from "../apps/api/src/modules/platform/platform.service";
import {
  acceptInvitation,
  changeMemberRole,
  inviteMember,
  removeMember,
  transferOwnership,
} from "../apps/api/src/modules/members/membership.service";
import {
  authorizeTenant,
  type AuthIdentity,
} from "../apps/api/src/modules/tenancy/tenant.service";

const BUSINESS_ID = "01JBUSINESS0000000000001";
const BUSINESS_PUBLIC_ID = "BIZ0001";
const USER_ID = "01JUSER0000000000000000001";

type Row = Record<string, unknown>;

const env = envSchema.parse({
  NODE_ENV: "test",
  APP_BASE_URL: "https://app.payrail.test",
  INVITATION_TTL_MINUTES: 60,
  COMPANY_API_KEY_TTL_DAYS: 30,
});

interface SelectContext {
  fields: Row;
  joins: unknown[];
  call: number;
  limit?: number;
}

type SelectHandler = (context: SelectContext) => Row[] | Promise<Row[]>;
type InsertHandler = (context: {
  table: unknown;
  values: Row;
  index: number;
}) => void | Promise<void>;
type UpdateHandler = (context: { table: unknown; values: Row }) => Row[] | Promise<Row[]>;

interface FakeState {
  selects: Map<unknown, SelectHandler>;
  selectCalls: Map<unknown, number>;
  insertRows: Array<{ table: unknown; values: Row }>;
  updateRows: Array<{ table: unknown; values: Row }>;
  onInsert?: InsertHandler;
  onUpdate?: UpdateHandler;
  transactionCount: number;
}

function createState(): FakeState {
  return {
    selects: new Map(),
    selectCalls: new Map(),
    insertRows: [],
    updateRows: [],
    transactionCount: 0,
  };
}

class SelectQuery {
  private table: unknown;
  private readonly joins: unknown[] = [];
  private limitValue: number | undefined;

  constructor(
    private readonly state: FakeState,
    private readonly fields: Row,
  ) {}

  from(table: unknown): this {
    this.table = table;
    return this;
  }

  innerJoin(table: unknown): this {
    this.joins.push(table);
    return this;
  }

  where(): this {
    return this;
  }

  orderBy(): this {
    return this;
  }

  limit(value: number): this {
    this.limitValue = value;
    return this;
  }

  then<TResult1 = Row[], TResult2 = never>(
    onfulfilled?: ((value: Row[]) => TResult1 | PromiseLike<TResult1>) | undefined,
    onrejected?: ((reason: unknown) => TResult2 | PromiseLike<TResult2>) | undefined,
  ): Promise<TResult1 | TResult2> {
    return this.execute().then(onfulfilled, onrejected);
  }

  private execute(): Promise<Row[]> {
    const call = (this.state.selectCalls.get(this.table) ?? 0) + 1;
    this.state.selectCalls.set(this.table, call);
    const handler = this.state.selects.get(this.table);
    return Promise.resolve(
      handler?.({ fields: this.fields, joins: this.joins, call, limit: this.limitValue }) ?? [],
    );
  }
}

class UpdateQuery {
  private values: Row = {};

  constructor(
    private readonly state: FakeState,
    private readonly table: unknown,
  ) {}

  set(values: Row): this {
    this.values = values;
    return this;
  }

  where(): this {
    return this;
  }

  returning(): Promise<Row[]> {
    return this.execute();
  }

  then<TResult1 = Row[], TResult2 = never>(
    onfulfilled?: ((value: Row[]) => TResult1 | PromiseLike<TResult1>) | undefined,
    onrejected?: ((reason: unknown) => TResult2 | PromiseLike<TResult2>) | undefined,
  ): Promise<TResult1 | TResult2> {
    return this.execute().then(onfulfilled, onrejected);
  }

  private execute(): Promise<Row[]> {
    this.state.updateRows.push({ table: this.table, values: this.values });
    return Promise.resolve(this.state.onUpdate?.({ table: this.table, values: this.values }) ?? []);
  }
}

function createFakeDb(state: FakeState): Db {
  const writer = {
    select: (fields: Row = {}) => new SelectQuery(state, fields),
    insert: (table: unknown) => ({
      values: async (values: Row) => {
        const index = state.insertRows.push({ table, values }) - 1;
        await state.onInsert?.({ table, values, index });
      },
    }),
    update: (table: unknown) => new UpdateQuery(state, table),
    delete: () => ({ where: async () => undefined }),
  };

  return {
    ...writer,
    transaction: async (callback: (tx: typeof writer) => Promise<unknown>) => {
      state.transactionCount += 1;
      return callback(writer);
    },
  } as unknown as Db;
}

function createPublisher() {
  const publish = vi.fn(async (_event: unknown) => {});
  return { emailPublisher: { publish } as unknown as EmailPublisher, publish };
}

function tenantRow(options: {
  role?: "owner" | "admin" | "member";
  status?: string;
} = {}) {
  return {
    membership: {
      id: "MEMB0001",
      role: options.role ?? "owner",
      status: "active",
    },
    business: {
      id: BUSINESS_ID,
      publicId: BUSINESS_PUBLIC_ID,
      name: "Acme Payments",
      slug: "acme-payments",
      email: "owner@example.com",
      environment: "sandbox",
      status: options.status ?? "active",
      createdAt: new Date("2026-01-01T00:00:00.000Z"),
      updatedAt: new Date("2026-01-01T00:00:00.000Z"),
    },
  };
}

function tenantHarness(row = tenantRow()) {
  const state = createState();
  state.selects.set(businesses, (context) =>
    context.joins.length > 0 ? [row] : [row.business],
  );
  return { db: createFakeDb(state), state, row };
}

function sessionIdentity(overrides: Partial<AuthIdentity> = {}): AuthIdentity {
  return {
    userId: USER_ID,
    businessId: BUSINESS_ID,
    businessPublicId: BUSINESS_PUBLIC_ID,
    authMethod: "session",
    ...overrides,
  };
}

function apiKeyIdentity(overrides: Partial<AuthIdentity> = {}): AuthIdentity {
  return {
    userId: "api-key-creator",
    businessId: BUSINESS_ID,
    businessPublicId: BUSINESS_PUBLIC_ID,
    authMethod: "api_key",
    apiKeyId: "01JAPIKEY00000000000001",
    apiKeyPublicId: "API0001",
    ...overrides,
  };
}

function mockRequest(headers: Record<string, string>): Request {
  return {
    method: "GET",
    headers,
    get(name: string) {
      return headers[name.toLowerCase()];
    },
  } as unknown as Request;
}

function runMiddleware(
  middleware: (req: Request, res: Response, next: NextFunction) => Promise<void>,
  req: Request,
): Promise<void> {
  return new Promise((resolve, reject) => {
    void middleware(req, {} as Response, ((error?: unknown) => {
      if (error) reject(error);
      else resolve();
    }) as NextFunction);
  });
}

describe("Milestone 2 tenant lifecycle and authorization", () => {
  it("blocks missing memberships, inactive lifecycle states, and unprivileged roles", async () => {
    const missing = createState();
    missing.selects.set(businesses, () => []);
    await expect(
      authorizeTenant(createFakeDb(missing), sessionIdentity(), BUSINESS_PUBLIC_ID),
    ).rejects.toBeInstanceOf(NotFoundError);

    const { db } = tenantHarness(tenantRow({ status: "pending", role: "member" }));
    await expect(
      authorizeTenant(db, sessionIdentity(), BUSINESS_PUBLIC_ID),
    ).rejects.toBeInstanceOf(ForbiddenError);
    await expect(
      authorizeTenant(db, sessionIdentity(), BUSINESS_PUBLIC_ID, {
        statuses: ["pending"],
        permission: "view_business",
      }),
    ).resolves.toMatchObject({ businessStatus: "pending", role: "member" });
    await expect(
      authorizeTenant(db, sessionIdentity(), BUSINESS_PUBLIC_ID, {
        statuses: ["pending"],
        permission: "invite_members",
      }),
    ).rejects.toMatchObject({ message: "Insufficient business role" });
  });

  it("prevents an API key from selecting another tenant", async () => {
    const { db } = tenantHarness();
    await expect(
      authorizeTenant(
        db,
        apiKeyIdentity({ businessId: "01JOTHER00000000000000001", businessPublicId: "OTHER01" }),
        BUSINESS_PUBLIC_ID,
      ),
    ).rejects.toBeInstanceOf(ForbiddenError);
  });

  it("creates businesses as pending with the creator as owner", async () => {
    const state = createState();
    state.selects.set(users, () => [
      {
        id: USER_ID,
        email: "owner@example.com",
        emailVerifiedAt: new Date("2026-01-01T00:00:00.000Z"),
        isActive: true,
      },
    ]);
    state.selects.set(businesses, () => [{ ...tenantRow({ status: "pending" }).business }]);
    state.onInsert = ({ table, index }) => {
      if (table === businesses && index === 0) {
        throw Object.assign(new Error("duplicate slug"), {
          code: "23505",
          constraint: "businesses_slug_uq",
        });
      }
    };
    const { emailPublisher } = createPublisher();

    const created = await createBusiness(
      createFakeDb(state),
      {
        userId: USER_ID,
        name: "Acme Payments",
        email: "billing@example.com",
        environment: "sandbox",
      },
      emailPublisher,
    );

    // The unique violation aborted the first transaction; the retry must use a
    // new transaction and a fresh public identifier.
    expect(state.transactionCount).toBe(2);
    const businessInserts = state.insertRows.filter((row) => row.table === businesses);
    expect(businessInserts).toHaveLength(2);
    expect(businessInserts[1]?.values).toMatchObject({ status: "pending" });
    expect(businessInserts[1]?.values).not.toHaveProperty("kybStatus");
    expect(
      state.insertRows.find((row) => row.table === memberships)?.values,
    ).toMatchObject({ userId: USER_ID, role: "owner", status: "active" });
    expect(
      state.insertRows.find((row) => row.table === auditLogs)?.values,
    ).toMatchObject({ action: "business.created", metadata: { status: "pending" } });
    expect(created.status).toBe("pending");
  });
});

describe("Milestone 2 membership management", () => {
  it("stores only invitation token hashes and emails the raw token once", async () => {
    const { db, state } = tenantHarness();
    const { emailPublisher, publish } = createPublisher();

    const result = await inviteMember(
      { db, env, emailPublisher },
      sessionIdentity(),
      BUSINESS_PUBLIC_ID,
      { email: " New@Example.com ", role: "admin" },
    );

    const invitation = state.insertRows.find((row) => row.table === businessInvitations)?.values;
    const event = publish.mock.calls[0]?.[0] as { data: { token: string } } | undefined;
    expect(result.email).toBe("new@example.com");
    expect(invitation).toMatchObject({ email: "new@example.com", role: "admin" });
    expect(invitation?.tokenHash).toMatch(/^[a-f0-9]{64}$/);
    expect(event?.data.token).toBeTruthy();
    expect(invitation?.tokenHash).toBe(hashToken(event!.data.token));
    expect(JSON.stringify(state.insertRows.map((row) => row.values))).not.toContain(
      event!.data.token,
    );
    expect(
      state.insertRows.find((row) => row.table === auditLogs)?.values,
    ).toMatchObject({ action: "membership.invited" });
  });

  it("revokes expired invitations before inserting a replacement", async () => {
    const { db, state } = tenantHarness();
    const { emailPublisher } = createPublisher();

    await inviteMember(
      { db, env, emailPublisher },
      sessionIdentity(),
      BUSINESS_PUBLIC_ID,
      { email: "Invitee@Example.com ", role: "member" },
    );

    const revocation = state.updateRows.find((row) => row.table === businessInvitations);
    expect(revocation?.values).toMatchObject({
      revokedAt: expect.any(Date),
      updatedAt: expect.any(Date),
    });
    expect(state.updateRows.filter((row) => row.table === businessInvitations)).toHaveLength(1);
  });

  it("accepts an invitation exactly once", async () => {
    const token = createOpaqueToken(32).token;
    const invitation: Row = {
      id: "01JINVITE000000000000001",
      businessId: BUSINESS_ID,
      email: "invitee@example.com",
      role: "admin",
      tokenHash: hashToken(token),
      expiresAt: new Date(Date.now() + 60 * 60 * 1000),
      acceptedAt: null,
      revokedAt: null,
    };
    const state = createState();
    state.selects.set(users, () => [
      { id: USER_ID, email: "invitee@example.com", isActive: true },
    ]);
    state.selects.set(businessInvitations, () => [{ invitation }]);
    state.selects.set(businesses, () => [{ publicId: BUSINESS_PUBLIC_ID }]);
    state.onUpdate = ({ table, values }) => {
      if (table === businessInvitations) {
        Object.assign(invitation, values);
        return [{ id: invitation.id }];
      }
      return [];
    };
    const { emailPublisher } = createPublisher();
    const deps = { db: createFakeDb(state), env, emailPublisher };

    const accepted = await acceptInvitation(deps, USER_ID, token);
    expect(accepted).toMatchObject({ business_public_id: BUSINESS_PUBLIC_ID, role: "admin" });
    expect(
      state.insertRows.find((row) => row.table === memberships)?.values,
    ).toMatchObject({ userId: USER_ID, role: "admin", status: "active" });
    expect(
      state.insertRows.find((row) => row.table === auditLogs)?.values,
    ).toMatchObject({ action: "membership.accepted" });

    await expect(acceptInvitation(deps, USER_ID, token)).rejects.toBeInstanceOf(NotFoundError);
  });

  it("protects the last owner and prevents self-elevation", async () => {
    const { db, state } = tenantHarness();
    state.selects.set(memberships, (context) => {
      if ("value" in context.fields) return [{ value: 1 }];
      if (context.joins.length > 0) {
        return [
          {
            membership: { id: "MEMB0002", role: "owner", status: "active" },
            user: { publicId: "USER002", email: "other@example.com" },
          },
        ];
      }
      return [{ id: "MEMB0001" }];
    });
    const { emailPublisher } = createPublisher();
    const deps = { db, env, emailPublisher };

    await expect(
      removeMember(deps, sessionIdentity(), BUSINESS_PUBLIC_ID, "USER002"),
    ).rejects.toBeInstanceOf(ConflictError);
    await expect(
      changeMemberRole(deps, sessionIdentity(), BUSINESS_PUBLIC_ID, "USER002", "owner"),
    ).rejects.toBeInstanceOf(ValidationError);
  });

  it("transfers ownership by demoting the current owner first", async () => {
    const { db, state } = tenantHarness();
    state.selects.set(memberships, (context) => {
      if ("value" in context.fields) return [{ value: 2 }];
      if (context.joins.length > 0) {
        return [
          {
            membership: { id: "MEMB0002", role: "admin", status: "active" },
            user: { publicId: "USER002", email: "other@example.com" },
          },
        ];
      }
      return [{ id: "MEMB0001" }];
    });
    const { emailPublisher } = createPublisher();

    const result = await transferOwnership(
      { db, env, emailPublisher },
      sessionIdentity(),
      BUSINESS_PUBLIC_ID,
      "USER002",
    );

    const roleUpdates = state.updateRows
      .filter((row) => row.table === memberships)
      .map((row) => row.values.role);
    expect(roleUpdates).toEqual(["admin", "owner"]);
    expect(result).toMatchObject({ user_public_id: "USER002", role: "owner" });
  });
});

describe("Milestone 2 business lifecycle without KYB", () => {
  it("requires a platform-admin reason before suspending a business", async () => {
    const { db, state, row } = tenantHarness();
    state.selects.set(businesses, () => [row.business]);
    state.onUpdate = ({ table, values }) => {
      if (table === businesses) Object.assign(row.business, values);
      return [];
    };
    const deps = { db };

    await expect(
      changeBusinessStatus(deps, "01JADMIN0000000000000001", BUSINESS_PUBLIC_ID, {
        status: "suspended",
      }),
    ).rejects.toBeInstanceOf(ValidationError);

    const result = await changeBusinessStatus(
      deps,
      "01JADMIN0000000000000001",
      BUSINESS_PUBLIC_ID,
      { status: "suspended", reason: "Compliance review" },
    );
    expect(result.status).toBe("suspended");
    expect(
      state.insertRows.find((entry) => entry.table === auditLogs)?.values,
    ).toMatchObject({
      actorType: "platform_admin",
      action: "business.status_changed",
      metadata: { to_status: "suspended", reason_provided: true },
    });
  });
});

describe("Milestone 2 PayRail company API keys", () => {
  it("returns the plaintext key once and stores only its hash", async () => {
    const { db, state } = tenantHarness();
    let keyRow: Row | undefined;
    state.selects.set(apiKeys, () => (keyRow ? [keyRow] : []));
    state.selects.set(users, () => [{ publicId: "OWNER01" }]);
    state.onInsert = ({ table, values }) => {
      if (table === apiKeys) keyRow = { ...values };
    };

    const result = await createCompanyApiKey({ db, env }, sessionIdentity(), BUSINESS_PUBLIC_ID, {
      name: "Server key",
    });

    expect(result.token).toMatch(/^prk_[A-Za-z0-9]{8}\.[A-Za-z0-9_-]{40,}$/);
    expect(keyRow?.keyHash).toBe(hashToken(result.token));
    expect(result.api_key.key_prefix).toBe(result.token.split(".")[0]);
    expect(result.api_key.created_by).toBe("OWNER01");
    expect(JSON.stringify(state.insertRows.map((row) => row.values))).not.toContain(
      result.token,
    );
    expect(
      state.insertRows.find((entry) => entry.table === auditLogs)?.values,
    ).toMatchObject({ action: "api_key.created" });

    await expect(
      listCompanyApiKeys({ db, env }, apiKeyIdentity(), BUSINESS_PUBLIC_ID),
    ).rejects.toBeInstanceOf(ForbiddenError);
  });

  it("revokes a key in its tenant without exposing the hash", async () => {
    const { db, state } = tenantHarness();
    const key: Row = {
      id: "01JKEY0000000000000000001",
      publicId: "KEY0001",
      businessId: BUSINESS_ID,
      name: "Server key",
      keyPrefix: "prk_KEY0001A",
      keyHash: hashToken("a".repeat(43)),
      createdByUserId: USER_ID,
      expiresAt: new Date(Date.now() + 86_400_000),
      lastUsedAt: null,
      revokedAt: null,
      rotatedAt: null,
      createdAt: new Date("2026-01-01T00:00:00.000Z"),
    };
    state.selects.set(apiKeys, () => [key]);
    state.selects.set(users, () => [{ publicId: "OWNER01" }]);
    state.onUpdate = ({ table, values }) => {
      if (table === apiKeys) Object.assign(key, values);
      return [];
    };

    const revoked = await revokeCompanyApiKey(
      { db, env },
      sessionIdentity(),
      BUSINESS_PUBLIC_ID,
      "KEY0001",
    );

    expect(revoked.api_key.revoked_at).toBeInstanceOf(Date);
    expect(revoked.api_key).not.toHaveProperty("key_hash");
    expect(
      state.insertRows.find((entry) => entry.table === auditLogs)?.values,
    ).toMatchObject({ action: "api_key.revoked" });
  });

  it("rotates a key to a fresh secret and revokes the previous one", async () => {
    const { db, state } = tenantHarness();
    const original: Row = {
      id: "01JKEY0000000000000000002",
      publicId: "KEY0002",
      businessId: BUSINESS_ID,
      name: "Server key",
      keyPrefix: "prk_KEY0002A",
      keyHash: hashToken("a".repeat(43)),
      createdByUserId: USER_ID,
      expiresAt: new Date(Date.now() + 86_400_000),
      lastUsedAt: null,
      revokedAt: null,
      rotatedAt: null,
      createdAt: new Date("2026-01-01T00:00:00.000Z"),
    };
    let current = original;
    state.selects.set(apiKeys, () => [current]);
    state.selects.set(users, () => [{ publicId: "OWNER01" }]);
    state.onUpdate = ({ table, values }) => {
      if (table === apiKeys) Object.assign(original, values);
      return [];
    };
    state.onInsert = ({ table, values }) => {
      if (table === apiKeys) current = { ...values };
    };

    const rotated = await rotateCompanyApiKey(
      { db, env },
      sessionIdentity(),
      BUSINESS_PUBLIC_ID,
      "KEY0002",
    );

    expect(rotated.token).not.toBe("a".repeat(43));
    expect(original.revokedAt).toBeInstanceOf(Date);
    expect(original.rotatedAt).toBeInstanceOf(Date);
    expect(rotated.api_key.public_id).not.toBe("KEY0002");
    expect(current.keyHash).toBe(hashToken(rotated.token));
    expect(
      state.insertRows.find((entry) => entry.table === auditLogs)?.values,
    ).toMatchObject({ action: "api_key.rotated" });
  });

  it("authenticates a scoped key and updates lastUsedAt without granting platform admin", async () => {
    const token = `prk_ABCDEF12.${"c".repeat(43)}`;
    const state = createState();
    state.selects.set(apiKeys, () => [
      {
        key: {
          id: "01JKEY0000000000000000002",
          publicId: "KEY0002",
          businessId: BUSINESS_ID,
          keyHash: hashToken(token),
          createdByUserId: USER_ID,
          revokedAt: null,
          expiresAt: new Date(Date.now() + 86_400_000),
        },
        business: {
          id: BUSINESS_ID,
          publicId: BUSINESS_PUBLIC_ID,
          status: "active",
        },
      },
    ]);
    const middleware = createApiKeyAuth(createFakeDb(state));

    const req = mockRequest({ authorization: `Bearer ${token}` });
    await runMiddleware(middleware, req);

    expect(req.auth).toMatchObject({
      authMethod: "api_key",
      isPlatformAdmin: false,
      businessPublicId: BUSINESS_PUBLIC_ID,
      apiKeyId: "01JKEY0000000000000000002",
    });
    expect(state.updateRows).toMatchObject([
      { table: apiKeys, values: { lastUsedAt: expect.any(Date) } },
    ]);

    await expect(
      runMiddleware(middleware, mockRequest({ "x-api-key": "not-a-company-key" })),
    ).rejects.toBeInstanceOf(UnauthorizedError);
  });
});

describe("Milestone 2 audit projection", () => {
  it("omits internal resource IDs, actor IDs, and metadata from tenant audit listings", async () => {
    const state = createState();
    const createdAt = new Date("2026-02-01T00:00:00.000Z");
    state.selects.set(auditLogs, () => [
      {
        id: "01JAUDIT0000000000000001",
        action: "membership.invited",
        actorType: "user",
        actorId: USER_ID,
        resourceType: "membership_invitation",
        resourceId: "01JINVITE000000000000001",
        metadata: { token: "must-never-be-projected" },
        createdAt,
      },
      {
        id: "01JAUDIT0000000000000002",
        action: "api_key.created",
        actorType: "api_key",
        actorId: "01JKEY0000000000000001",
        resourceType: "api_key",
        resourceId: "KEY0001",
        metadata: { secret: "must-never-be-projected" },
        createdAt,
      },
    ]);
    state.selects.set(users, () => [{ id: USER_ID, publicId: "OWNER01" }]);
    state.selects.set(apiKeys, () => [{ id: "01JKEY0000000000000001", publicId: "KEY0001" }]);

    const events = await listTenantAudit(createFakeDb(state), BUSINESS_ID);

    expect(events).toEqual([
      {
        action: "membership.invited",
        actor_type: "user",
        actor_public_id: "OWNER01",
        resource_type: "membership_invitation",
        resource_public_id: null,
        created_at: createdAt,
      },
      {
        action: "api_key.created",
        actor_type: "api_key",
        actor_public_id: "KEY0001",
        resource_type: "api_key",
        resource_public_id: "KEY0001",
        created_at: createdAt,
      },
    ]);
    expect(JSON.stringify(events)).not.toContain("must-never-be-projected");
    expect(JSON.stringify(events)).not.toContain("01JINVITE000000000000001");
  });
});
