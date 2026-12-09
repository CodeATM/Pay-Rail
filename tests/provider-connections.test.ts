import { loadEnv } from "@payrail/config";
import {
  auditLogs,
  businesses,
  memberships,
  providerConnections,
  type Db,
} from "@payrail/database";
import type {
  EncryptedProviderCredentials,
  ProviderCredentialContext,
  ProviderCredentialDecryptor,
  ProviderCredentialEncryptor,
  ProviderCredentialValues,
} from "@payrail/provider-credentials";
import {
  ProviderValidationError,
  type ProviderAdapter,
  type ProviderRegistry,
} from "@payrail/providers";
import express, { type Express } from "express";
import request from "supertest";
import { describe, expect, it, vi } from "vitest";
import { installBodyParsing, installErrorHandling } from "../apps/api/src/app";
import { hashToken } from "../apps/api/src/modules/identity/tokens";
import {
  getWebhookRoutingConnection,
  type ProviderConnectionDependencies,
} from "../apps/api/src/modules/providers/provider-connection.service";
import { requestContext } from "../apps/api/src/middleware/request-context";
import { createV1ProviderConnectionsRouter } from "../apps/api/src/routes/v1/provider-connections";

const BUSINESS_ID = "01JBUSINESS0000000000001";
const OTHER_BUSINESS_ID = "01JOTHERBUSINESS00000000001";
const CONNECTION_ID = "01JCONNECTION0000000000001";
const USER_ID = "01JUSER0000000000000000001";
const BUSINESS_PUBLIC_ID = "BIZ0001";
const CONNECTION_PUBLIC_ID = "CONN001";
const CSRF_TOKEN = "csrf-token-for-provider-tests";

const SECRET_KEY = "sk_test_SUPERSECRET_API_VALUE";
const NEW_SECRET_KEY = "sk_test_SUPERSECRET_ROTATED_VALUE";
const WEBHOOK_SECRET = "whsec_SUPERSECRET_API_WEBHOOK";
const FLW_SECRET_KEY = "FLWSECK_TEST-SUPERSECRET_FLW_VALUE";
const FLW_NEW_SECRET_KEY = "FLWSECK_TEST-SUPERSECRET_FLW_ROTATED";
const FLW_WEBHOOK_SECRET = "FLW-WEBHOOK-SUPERSECRET_HASH";
const NEW_FLW_WEBHOOK_SECRET = "FLW-WEBHOOK-SUPERSECRET_NEW_HASH";

const envelope: EncryptedProviderCredentials = {
  version: 1,
  ciphertext: "v1.iv.encrypted.tag",
  encryptedDataKey: "wrapped-key",
  keyId: "alias/payrail-provider-credentials-dev",
};

const validationPath = `/api/v1/businesses/${BUSINESS_PUBLIC_ID}/providers/connections/${CONNECTION_PUBLIC_ID}/validate`;

type UnknownRow = Record<string, unknown>;
type BusinessStatus = (typeof businesses.$inferSelect)["status"];
type BusinessRole = "owner" | "admin" | "member";

interface ConnectionRow extends UnknownRow {
  id: string;
  publicId: string;
  businessId: string;
  provider: string;
  environment: string;
  displayName: string;
  externalAccountId: string | null;
  status: string;
  lastValidatedAt: Date | null;
  createdAt: Date;
  updatedAt: Date;
  secretCiphertext: string;
  encryptedDataKey: string;
  kmsKeyArn: string;
}

function connectionRow(overrides: Partial<ConnectionRow> = {}): ConnectionRow {
  const then = new Date("2026-01-01T00:00:00.000Z");
  return {
    id: CONNECTION_ID,
    publicId: CONNECTION_PUBLIC_ID,
    businessId: BUSINESS_ID,
    provider: "paystack",
    environment: "test",
    displayName: "Paystack test",
    externalAccountId: null,
    status: "active",
    lastValidatedAt: then,
    createdAt: then,
    updatedAt: then,
    secretCiphertext: envelope.ciphertext,
    encryptedDataKey: envelope.encryptedDataKey,
    kmsKeyArn: envelope.keyId,
    ...overrides,
  };
}

interface FakeState {
  businessVisible: boolean;
  membershipActive: boolean;
  businessStatus: BusinessStatus;
  role: BusinessRole;
  authMethod: "session" | "api_key";
  connection?: ConnectionRow;
  inserts: Array<{ table: unknown; values: UnknownRow }>;
  updates: Array<{ table: unknown; values: UnknownRow }>;
  deletes: unknown[];
  insertError?: Error;
  updateError?: Error;
}

/** Extract Drizzle `eq()` column/value pairs so the fake DB honors scoping. */
function extractFilters(condition: unknown): Record<string, unknown> {
  const filters: Record<string, unknown> = {};
  let lastColumn: string | undefined;

  function walk(value: unknown): void {
    if (!value || typeof value !== "object") return;
    const candidate = value as {
      queryChunks?: unknown[];
      name?: unknown;
      table?: unknown;
      value?: unknown;
      encoder?: unknown;
    };
    if (Array.isArray(candidate.queryChunks)) {
      for (const chunk of candidate.queryChunks) walk(chunk);
      return;
    }
    if (typeof candidate.name === "string" && candidate.table && !candidate.encoder) {
      lastColumn = candidate.name;
      return;
    }
    if (candidate.encoder !== undefined && lastColumn) {
      filters[lastColumn] = candidate.value;
      lastColumn = undefined;
    }
  }

  walk(condition);
  return filters;
}

class FakeQuery {
  private table: unknown;
  private joined = false;
  private filters: Record<string, unknown> = {};

  constructor(
    private readonly state: FakeState,
    private readonly fields: UnknownRow,
  ) {}

  from(table: unknown): this {
    this.table = table;
    return this;
  }

  innerJoin(): this {
    this.joined = true;
    return this;
  }

  where(condition?: unknown): this {
    this.filters = extractFilters(condition);
    return this;
  }

  limit(): Promise<UnknownRow[]> {
    return Promise.resolve(this.resolve());
  }

  then<TResult1 = UnknownRow[], TResult2 = never>(
    onfulfilled?: ((value: UnknownRow[]) => TResult1 | PromiseLike<TResult1>) | undefined,
    onrejected?: ((reason: unknown) => TResult2 | PromiseLike<TResult2>) | undefined,
  ): Promise<TResult1 | TResult2> {
    return Promise.resolve(this.resolve()).then(onfulfilled, onrejected);
  }

  private resolve(): UnknownRow[] {
    if (this.table === businesses) {
      if (!this.state.businessVisible) return [];
      const business = {
        id: BUSINESS_ID,
        publicId: BUSINESS_PUBLIC_ID,
        name: "Acme Payments",
        status: this.state.businessStatus,
      };
      if (!this.joined) {
        return this.state.authMethod === "api_key" ? [{ business }] : [];
      }
      if (!this.state.membershipActive) return [];
      return [
        {
          membership: {
            id: "membership-1",
            role: this.state.role,
            status: "active",
          },
          business,
        },
      ];
    }
    if (this.table === memberships) {
      return this.state.membershipActive
        ? [{ id: "membership-1", role: this.state.role, status: "active" }]
        : [];
    }
    if (this.table === providerConnections && this.state.connection) {
      const row = this.state.connection;
      if (this.filters.business_id !== undefined && row.businessId !== this.filters.business_id) {
        return [];
      }
      if (this.filters.public_id !== undefined && row.publicId !== this.filters.public_id) {
        return [];
      }
      if (this.filters.id !== undefined && row.id !== this.filters.id) {
        return [];
      }
      const selected: UnknownRow = {};
      for (const key of Object.keys(this.fields)) {
        selected[key] = row[key] ?? null;
      }
      return [selected];
    }
    return [];
  }
}

function createFakeDb(state: FakeState): Db {
  const tx = {
    insert: (table: unknown) => ({
      values: async (values: UnknownRow) => {
        if (table === providerConnections && state.insertError) {
          throw state.insertError;
        }
        state.inserts.push({ table, values });
        if (table === providerConnections) {
          state.connection = values as ConnectionRow;
        }
      },
    }),
    update: (table: unknown) => ({
      set: (values: UnknownRow) => ({
        where: async () => {
          if (table === providerConnections && state.updateError) {
            throw state.updateError;
          }
          state.updates.push({ table, values });
          if (table === providerConnections && state.connection) {
            state.connection = { ...state.connection, ...values } as ConnectionRow;
          }
        },
      }),
    }),
    delete: (table: unknown) => ({
      where: async () => {
        state.deletes.push(table);
      },
    }),
  };

  const db = {
    select: (fields: UnknownRow = {}) => new FakeQuery(state, fields),
    insert: tx.insert,
    update: tx.update,
    delete: tx.delete,
    transaction: async (callback: (transaction: typeof tx) => Promise<unknown>) => callback(tx),
  };

  return db as unknown as Db;
}

interface Harness {
  app: Express;
  state: FakeState;
  deps: ProviderConnectionDependencies;
  encrypt: ReturnType<typeof vi.fn>;
  decrypt: ReturnType<typeof vi.fn>;
  contexts: ProviderCredentialContext[];
  decryptedContexts: ProviderCredentialContext[];
  decryptedEnvelopes: EncryptedProviderCredentials[];
  validated: ProviderCredentialValues[];
}

function createHarness(options: {
  businessVisible?: boolean;
  membershipActive?: boolean;
  businessStatus?: BusinessStatus;
  role?: BusinessRole;
  authMethod?: "session" | "api_key";
  connection?: ConnectionRow;
  connectionEnabled?: boolean;
  encryptError?: Error;
  insertError?: Error;
  updateError?: Error;
  decrypt?: ProviderCredentialDecryptor["decrypt"];
  validateCredentials?: ProviderAdapter["validateCredentials"];
} = {}): Harness {
  const state: FakeState = {
    businessVisible: options.businessVisible ?? true,
    membershipActive: options.membershipActive ?? true,
    businessStatus: options.businessStatus ?? "active",
    role: options.role ?? "owner",
    authMethod: options.authMethod ?? "session",
    connection: options.connection,
    inserts: [],
    updates: [],
    deletes: [],
    insertError: options.insertError,
    updateError: options.updateError,
  };
  const contexts: ProviderCredentialContext[] = [];
  const decryptedContexts: ProviderCredentialContext[] = [];
  const decryptedEnvelopes: EncryptedProviderCredentials[] = [];
  const validated: ProviderCredentialValues[] = [];
  const encrypt = vi.fn(
    async (values: ProviderCredentialValues, context: ProviderCredentialContext) => {
      if (options.encryptError) throw options.encryptError;
      contexts.push(context);
      validated.push(values);
      return envelope;
    },
  );
  const decrypt = vi.fn(
    async (input: EncryptedProviderCredentials, context: ProviderCredentialContext) => {
      decryptedEnvelopes.push(input);
      decryptedContexts.push(context);
      if (options.decrypt) return options.decrypt(input, context);
      return { secretKey: SECRET_KEY, webhookSecret: WEBHOOK_SECRET };
    },
  );
  const adapter: ProviderAdapter = {
    provider: "paystack",
    async validateCredentials(input) {
      validated.push(input.credentials);
      if (options.validateCredentials) return options.validateCredentials(input);
      return { valid: true, externalAccountId: "ACC-PAYSTACK-1" };
    },
  };
  const enabled = options.connectionEnabled ?? true;
  const supported = (name: string): boolean => enabled && (name === "paystack" || name === "flutterwave");
  const registry: ProviderRegistry = {
    list: () => [],
    get: (name) => ({
      name,
      label: name === "paystack" ? "Paystack" : name,
      status: supported(name) ? "available" : "registry_only",
      description: "test",
      credentialFields: [],
      supportsConnectionValidation: supported(name),
      supportsWebhooks: false,
    }),
    getAdapter: (name) => (supported(name) ? adapter : undefined),
  };
  const encryptor: ProviderCredentialEncryptor = { encrypt };
  const decryptor: ProviderCredentialDecryptor = { decrypt };
  const deps: ProviderConnectionDependencies = {
    db: createFakeDb(state),
    registry,
    encryptor,
    decryptor,
  };

  const app = express();
  app.use(requestContext);
  installBodyParsing(app);
  app.use((req, _res, next) => {
    const authMethod = options.authMethod ?? "session";
    Object.assign(req, {
      auth: {
        id: authMethod === "api_key" ? "api-key-1" : "session-1",
        userId: USER_ID,
        userPublicId: "USER0001",
        email: "user@example.com",
        emailVerifiedAt: new Date(),
        businessId: BUSINESS_ID,
        businessPublicId: BUSINESS_PUBLIC_ID,
        authMethod,
        isPlatformAdmin: false,
        apiKeyId: authMethod === "api_key" ? "api-key-1" : null,
        apiKeyPublicId: authMethod === "api_key" ? "API0001" : null,
      },
      sessionCsrfHash: hashToken(CSRF_TOKEN),
    });
    next();
  });
  app.use(
    "/api/v1/businesses/:businessPublicId/providers",
    createV1ProviderConnectionsRouter(deps, loadEnv({ NODE_ENV: "test" })),
  );
  installErrorHandling(app, loadEnv({ NODE_ENV: "test" }));

  return {
    app,
    state,
    deps,
    encrypt,
    decrypt,
    contexts,
    decryptedContexts,
    decryptedEnvelopes,
    validated,
  };
}

function csrfHeaders() {
  return {
    Cookie: `payrail_csrf=${CSRF_TOKEN}`,
    "x-csrf-token": CSRF_TOKEN,
  };
}

function createBody(provider = "paystack") {
  return {
    provider,
    environment: "test",
    displayName: "Paystack test",
    credentials: { secretKey: SECRET_KEY, webhookSecret: WEBHOOK_SECRET },
  };
}

function lastValidationAudit(state: FakeState): UnknownRow | undefined {
  const matches = state.inserts
    .filter(({ table }) => table === auditLogs)
    .map(({ values }) => values)
    .filter((values) => values.action === "provider_connection.validated");
  return matches[matches.length - 1];
}

describe("provider connection API", () => {
  it("resolves an active business through membership without a verification state before returning the catalog", async () => {
    const visible = createHarness();
    const catalog = await request(visible.app).get(
      `/api/v1/businesses/${BUSINESS_PUBLIC_ID}/providers`,
    );
    expect(catalog.status).toBe(200);
    expect(catalog.body.data.providers).toBeDefined();

    const hidden = createHarness({ businessVisible: false });
    const response = await request(hidden.app).get(
      `/api/v1/businesses/${BUSINESS_PUBLIC_ID}/providers`,
    );
    expect(response.status).toBe(404);
    expect(JSON.stringify(response.body)).not.toContain("secretKey");
  });

  it("rejects a user without an active membership", async () => {
    const harness = createHarness({ membershipActive: false });
    const response = await request(harness.app).get(
      `/api/v1/businesses/${BUSINESS_PUBLIC_ID}/providers/connections`,
    );

    expect(response.status).toBe(404);
    expect(response.body.error.code).toBe("not_found");
  });

  it("does not return ciphertext or credentials in connection responses", async () => {
    const harness = createHarness({ connection: connectionRow() });
    const response = await request(harness.app).get(
      `/api/v1/businesses/${BUSINESS_PUBLIC_ID}/providers/connections/${CONNECTION_PUBLIC_ID}`,
    );

    expect(response.status).toBe(200);
    expect(response.body.data.connection).toMatchObject({
      publicId: CONNECTION_PUBLIC_ID,
      provider: "paystack",
      environment: "test",
      webhookUrl: `http://localhost:3000/webhooks/paystack/test/${CONNECTION_PUBLIC_ID}`,
    });
    const body = JSON.stringify(response.body);
    expect(body).not.toContain("SUPERSECRET");
    expect(body).not.toContain("ciphertext");
    expect(body).not.toContain(envelope.encryptedDataKey);
    expect(body).not.toContain(CONNECTION_ID);
  });

  it("generates a Flutterwave webhook secret once when the caller omits it", async () => {
    const harness = createHarness();
    const credentials = { secretKey: FLW_SECRET_KEY };
    const response = await request(harness.app)
      .post(`/api/v1/businesses/${BUSINESS_PUBLIC_ID}/providers/connections`)
      .set(csrfHeaders())
      .send({ ...createBody("flutterwave"), displayName: "Flutterwave test", credentials });

    expect(response.status).toBe(201);
    const generated = response.body.data.webhook_secret_once;
    expect(generated).toMatch(/^whsec_[A-Za-z0-9_-]{43}$/);
    expect("webhook_secret_once" in response.body.data.connection).toBe(false);
    expect(response.body.data.connection).not.toHaveProperty("generatedWebhookSecret");
    expect(harness.validated[0]).toEqual({
      secretKey: FLW_SECRET_KEY,
      webhookSecret: generated,
    });
    expect(harness.encrypt.mock.calls[0]?.[0]).toEqual({
      secretKey: FLW_SECRET_KEY,
      webhookSecret: generated,
    });
    const stored = harness.state.inserts.find(({ table }) => table === providerConnections);
    expect(JSON.stringify(stored?.values)).not.toContain(generated);
  });

  it("does not generate a Paystack signing secret when the caller omits it", async () => {
    const harness = createHarness();
    const credentials = { secretKey: SECRET_KEY };
    const response = await request(harness.app)
      .post(`/api/v1/businesses/${BUSINESS_PUBLIC_ID}/providers/connections`)
      .set(csrfHeaders())
      .send({ ...createBody(), credentials });

    expect(response.status).toBe(201);
    expect("webhook_secret_once" in response.body.data).toBe(false);
    expect(harness.validated[0]).toEqual({ secretKey: SECRET_KEY });
    expect(harness.encrypt.mock.calls[0]?.[0]).toEqual({ secretKey: SECRET_KEY });
  });

  it("does not generate or decrypt a signing secret when rotating Paystack without one", async () => {
    const harness = createHarness({
      connection: connectionRow(),
      decrypt: async () => ({ secretKey: SECRET_KEY }),
    });
    const response = await request(harness.app)
      .post(`${validationPath.replace("/validate", "/rotate")}`)
      .set(csrfHeaders())
      .send({ credentials: { secretKey: NEW_SECRET_KEY } });

    expect(response.status).toBe(200);
    expect("webhook_secret_once" in response.body.data).toBe(false);
    expect(harness.decrypt).not.toHaveBeenCalled();
    expect(harness.encrypt.mock.calls[0]?.[0]).toEqual({ secretKey: NEW_SECRET_KEY });
  });

  it("encrypts with internal IDs and never persists plaintext on create", async () => {
    const harness = createHarness();
    const response = await request(harness.app)
      .post(`/api/v1/businesses/${BUSINESS_PUBLIC_ID}/providers/connections`)
      .set(csrfHeaders())
      .send(createBody());

    expect(response.status).toBe(201);
    expect(harness.contexts[0]).toEqual({
      businessId: BUSINESS_ID,
      connectionId: expect.stringMatching(/^[0-9A-Z]{26}$/),
      provider: "paystack",
    });
    const stored = harness.state.inserts.find(({ table }) => table === providerConnections);
    expect(stored?.values.secretCiphertext).toBe(envelope.ciphertext);
    expect(stored?.values.encryptedDataKey).toBe(envelope.encryptedDataKey);
    expect(JSON.stringify(stored?.values)).not.toContain("SUPERSECRET");
    expect(JSON.stringify(response.body)).not.toContain("SUPERSECRET");

    const audit = harness.state.inserts.find(({ table }) => table === auditLogs);
    expect(audit?.values.action).toBe("provider_connection.created");
    expect(JSON.stringify(audit?.values)).not.toContain("SUPERSECRET");
  });

  it("requires and verifies CSRF for synchronous validation", async () => {
    const harness = createHarness({ connection: connectionRow() });
    const denied = await request(harness.app).post(validationPath).send({});

    expect(denied.status).toBe(403);
    expect(harness.decrypt).not.toHaveBeenCalled();

    const allowed = await request(harness.app)
      .post(validationPath)
      .set(csrfHeaders())
      .send({});

    expect(allowed.status).toBe(200);
    expect(harness.decrypt).toHaveBeenCalledTimes(1);
  });

  it("decrypts with the exact context, validates synchronously, and returns no plaintext", async () => {
    const harness = createHarness({ connection: connectionRow() });
    const response = await request(harness.app)
      .post(validationPath)
      .set(csrfHeaders())
      .send({});

    expect(response.status).toBe(200);
    expect(response.body.data.validation).toMatchObject({
      outcome: "valid",
      valid: true,
      externalAccountId: "ACC-PAYSTACK-1",
    });
    expect(response.body.data.connection.status).toBe("active");
    expect(harness.decryptedEnvelopes[0]).toEqual(envelope);
    expect(harness.decryptedContexts[0]).toEqual({
      businessId: BUSINESS_ID,
      connectionId: CONNECTION_ID,
      provider: "paystack",
    });
    expect(harness.validated[0]).toEqual({
      secretKey: SECRET_KEY,
      webhookSecret: WEBHOOK_SECRET,
    });

    const update = harness.state.updates.find(({ table }) => table === providerConnections);
    expect(update?.values.status).toBe("active");
    expect(update?.values.lastValidatedAt).toBeInstanceOf(Date);
    expect(update?.values.externalAccountId).toBe("ACC-PAYSTACK-1");
    expect(lastValidationAudit(harness.state)?.metadata).toMatchObject({
      provider: "paystack",
      environment: "test",
      outcome: "valid",
    });
    expect(JSON.stringify(response.body)).not.toContain("SUPERSECRET");
    expect(
      JSON.stringify(harness.state.inserts.map(({ values }) => values)),
    ).not.toContain("SUPERSECRET");
  });

  it("marks credentials disconnected when the provider definitively rejects them", async () => {
    const harness = createHarness({
      connection: connectionRow(),
      validateCredentials: async () => ({
        valid: false,
        reason: "Paystack rejected the secret key",
      }),
    });
    const response = await request(harness.app)
      .post(validationPath)
      .set(csrfHeaders())
      .send({});

    expect(response.status).toBe(200);
    expect(response.body.data.validation).toMatchObject({
      outcome: "invalid_credentials",
      valid: false,
      reason: "Paystack rejected the secret key",
    });
    expect(response.body.data.connection.status).toBe("disconnected");
    expect(response.body.data.connection.lastValidatedAt).not.toBe("2026-01-01T00:00:00.000Z");
    expect(lastValidationAudit(harness.state)?.metadata).toMatchObject({
      outcome: "invalid_credentials",
    });
    expect(JSON.stringify(response.body)).not.toContain("SUPERSECRET");
  });

  it("does not mark credentials invalid when the provider is unavailable", async () => {
    const harness = createHarness({
      connection: connectionRow(),
      validateCredentials: async () => {
        throw new ProviderValidationError(
          "paystack",
          "Paystack credential validation is unavailable",
          503,
          "provider_unavailable",
        );
      },
    });
    const response = await request(harness.app)
      .post(validationPath)
      .set(csrfHeaders())
      .send({});

    expect(response.status).toBe(200);
    expect(response.body.data.validation).toMatchObject({
      outcome: "provider_unavailable",
      valid: false,
    });
    expect(response.body.data.connection.status).toBe("active");
    expect(response.body.data.connection.lastValidatedAt).toBe("2026-01-01T00:00:00.000Z");
    expect(harness.state.updates).toEqual([]);
    expect(lastValidationAudit(harness.state)?.metadata).toMatchObject({
      outcome: "provider_unavailable",
    });
  });

  it("does not mark credentials invalid when validation times out", async () => {
    const harness = createHarness({
      connection: connectionRow(),
      validateCredentials: async () => {
        throw new ProviderValidationError(
          "paystack",
          "Paystack credential validation timed out",
          undefined,
          "provider_timeout",
        );
      },
    });
    const response = await request(harness.app)
      .post(validationPath)
      .set(csrfHeaders())
      .send({});

    expect(response.status).toBe(200);
    expect(response.body.data.validation).toMatchObject({
      outcome: "provider_timeout",
      valid: false,
    });
    expect(response.body.data.connection.status).toBe("active");
    expect(harness.state.updates).toEqual([]);
    expect(lastValidationAudit(harness.state)?.metadata).toMatchObject({
      outcome: "provider_timeout",
    });
  });

  it("reports credential decryption failures without changing connection state", async () => {
    const harness = createHarness({
      connection: connectionRow(),
      decrypt: async () => {
        throw new Error("KMS rejected the context");
      },
    });
    const response = await request(harness.app)
      .post(validationPath)
      .set(csrfHeaders())
      .send({});

    expect(response.status).toBe(200);
    expect(response.body.data.validation).toMatchObject({
      outcome: "credential_decryption_failed",
      valid: false,
      reason: "Stored credentials could not be decrypted",
    });
    expect(response.body.data.connection.status).toBe("active");
    expect(harness.state.updates).toEqual([]);
    expect(lastValidationAudit(harness.state)?.metadata).toMatchObject({
      outcome: "credential_decryption_failed",
    });
    expect(JSON.stringify(response.body)).not.toContain("KMS rejected the context");
  });

  it("rejects registry-only providers before encryption", async () => {
    const harness = createHarness({ connectionEnabled: false });
    const response = await request(harness.app)
      .post(`/api/v1/businesses/${BUSINESS_PUBLIC_ID}/providers/connections`)
      .set(csrfHeaders())
      .send(createBody("remita"));

    expect(response.status).toBe(400);
    expect(harness.encrypt).not.toHaveBeenCalled();
    expect(harness.decrypt).not.toHaveBeenCalled();
  });

  it("rotates under the existing internal connection ID", async () => {
    const harness = createHarness({ connection: connectionRow() });
    const response = await request(harness.app)
      .post(
        `/api/v1/businesses/${BUSINESS_PUBLIC_ID}/providers/connections/${CONNECTION_PUBLIC_ID}/rotate`,
      )
      .set(csrfHeaders())
      .send({ credentials: { secretKey: NEW_SECRET_KEY } });

    expect(response.status).toBe(200);
    expect(harness.contexts[0]).toEqual({
      businessId: BUSINESS_ID,
      connectionId: CONNECTION_ID,
      provider: "paystack",
    });
    const update = harness.state.updates.find(({ table }) => table === providerConnections);
    expect(update?.values.secretCiphertext).toBe(envelope.ciphertext);
    expect(JSON.stringify(update?.values)).not.toContain("SUPERSECRET");
  });

  it("deletes with CSRF and writes identifier-only audit metadata", async () => {
    const harness = createHarness({ connection: connectionRow() });
    const response = await request(harness.app)
      .delete(
        `/api/v1/businesses/${BUSINESS_PUBLIC_ID}/providers/connections/${CONNECTION_PUBLIC_ID}`,
      )
      .set(csrfHeaders());

    expect(response.status).toBe(204);
    expect(harness.state.deletes).toContain(providerConnections);
    const audit = harness.state.inserts.find(({ table }) => table === auditLogs);
    expect(audit?.values.action).toBe("provider_connection.deleted");
    expect(audit?.values.resourceId).toBe(CONNECTION_PUBLIC_ID);
  });

  it("allows owner and admin sessions to manage provider connections", async () => {
    for (const role of ["owner", "admin"] as const) {
      const harness = createHarness({ role });
      const response = await request(harness.app)
        .post(`/api/v1/businesses/${BUSINESS_PUBLIC_ID}/providers/connections`)
        .set(csrfHeaders())
        .send(createBody());

      expect(response.status).toBe(201);
      expect(harness.state.inserts.some(({ table }) => table === providerConnections)).toBe(true);
    }
  });

  it("denies member sessions for every provider credential operation", async () => {
    const harness = createHarness({ role: "member", connection: connectionRow() });
    const create = await request(harness.app)
      .post(`/api/v1/businesses/${BUSINESS_PUBLIC_ID}/providers/connections`)
      .set(csrfHeaders())
      .send(createBody());
    const validate = await request(harness.app).post(validationPath).set(csrfHeaders()).send({});
    const rotate = await request(harness.app)
      .post(`${validationPath.replace("/validate", "/rotate")}`)
      .set(csrfHeaders())
      .send({ credentials: { secretKey: NEW_SECRET_KEY } });
    const del = await request(harness.app)
      .delete(`/api/v1/businesses/${BUSINESS_PUBLIC_ID}/providers/connections/${CONNECTION_PUBLIC_ID}`)
      .set(csrfHeaders());

    for (const response of [create, validate, rotate, del]) {
      expect(response.status).toBe(403);
      expect(response.body.error.code).toBe("forbidden");
    }
    expect(harness.encrypt).not.toHaveBeenCalled();
    expect(harness.decrypt).not.toHaveBeenCalled();
    expect(harness.state.updates).toEqual([]);
    expect(harness.state.deletes).toEqual([]);
  });

  it("denies company API keys for every provider credential operation", async () => {
    const harness = createHarness({
      authMethod: "api_key",
      connection: connectionRow(),
    });
    const create = await request(harness.app)
      .post(`/api/v1/businesses/${BUSINESS_PUBLIC_ID}/providers/connections`)
      .set(csrfHeaders())
      .send(createBody());
    const validate = await request(harness.app).post(validationPath).set(csrfHeaders()).send({});
    const rotate = await request(harness.app)
      .post(`${validationPath.replace("/validate", "/rotate")}`)
      .set(csrfHeaders())
      .send({ credentials: { secretKey: NEW_SECRET_KEY } });
    const del = await request(harness.app)
      .delete(`/api/v1/businesses/${BUSINESS_PUBLIC_ID}/providers/connections/${CONNECTION_PUBLIC_ID}`)
      .set(csrfHeaders());

    for (const response of [create, validate, rotate, del]) {
      expect(response.status).toBe(403);
      expect(response.body.error.code).toBe("forbidden");
      expect(response.body.error.message).toContain("Session authentication required");
    }
    expect(harness.encrypt).not.toHaveBeenCalled();
    expect(harness.decrypt).not.toHaveBeenCalled();
    expect(harness.state.updates).toEqual([]);
    expect(harness.state.deletes).toEqual([]);
  });

  it("denies provider management for inactive businesses", async () => {
    const harness = createHarness({ businessStatus: "suspended" });
    const response = await request(harness.app)
      .post(`/api/v1/businesses/${BUSINESS_PUBLIC_ID}/providers/connections`)
      .set(csrfHeaders())
      .send(createBody());

    expect(response.status).toBe(403);
    expect(harness.encrypt).not.toHaveBeenCalled();
  });

  it("denies cross-tenant connection retrieval", async () => {
    const harness = createHarness({
      connection: connectionRow({ businessId: OTHER_BUSINESS_ID }),
    });
    const response = await request(harness.app).get(
      `/api/v1/businesses/${BUSINESS_PUBLIC_ID}/providers/connections/${CONNECTION_PUBLIC_ID}`,
    );

    expect(response.status).toBe(404);
    expect(JSON.stringify(response.body)).not.toContain("SUPERSECRET");
  });

  it("denies cross-tenant connection validation", async () => {
    const harness = createHarness({
      connection: connectionRow({ businessId: OTHER_BUSINESS_ID }),
    });
    const response = await request(harness.app).post(validationPath).set(csrfHeaders()).send({});

    expect(response.status).toBe(404);
    expect(harness.decrypt).not.toHaveBeenCalled();
  });

  it("denies cross-tenant connection rotation", async () => {
    const harness = createHarness({
      connection: connectionRow({ businessId: OTHER_BUSINESS_ID }),
    });
    const response = await request(harness.app)
      .post(`${validationPath.replace("/validate", "/rotate")}`)
      .set(csrfHeaders())
      .send({ credentials: { secretKey: NEW_SECRET_KEY } });

    expect(response.status).toBe(404);
    expect(harness.encrypt).not.toHaveBeenCalled();
    expect(harness.state.updates).toEqual([]);
  });

  it("denies cross-tenant connection deletion", async () => {
    const harness = createHarness({
      connection: connectionRow({ businessId: OTHER_BUSINESS_ID }),
    });
    const response = await request(harness.app)
      .delete(`/api/v1/businesses/${BUSINESS_PUBLIC_ID}/providers/connections/${CONNECTION_PUBLIC_ID}`)
      .set(csrfHeaders());

    expect(response.status).toBe(404);
    expect(harness.state.deletes).toEqual([]);
  });

  it("creates no connection when provider validation fails", async () => {
    const harness = createHarness({
      validateCredentials: async () => ({ valid: false, reason: "Rejected secret key" }),
    });
    const response = await request(harness.app)
      .post(`/api/v1/businesses/${BUSINESS_PUBLIC_ID}/providers/connections`)
      .set(csrfHeaders())
      .send(createBody());

    expect(response.status).toBe(422);
    expect(harness.encrypt).not.toHaveBeenCalled();
    expect(harness.state.inserts).toEqual([]);
    expect(harness.state.connection).toBeUndefined();
  });

  it("creates no connection on KMS failure and does not log credentials", async () => {
    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    const harness = createHarness({
      encryptError: new Error(`KMS failed while encrypting ${SECRET_KEY}`),
    });
    try {
      const response = await request(harness.app)
        .post(`/api/v1/businesses/${BUSINESS_PUBLIC_ID}/providers/connections`)
        .set(csrfHeaders())
        .send(createBody());

      expect(response.status).toBe(500);
      expect(harness.state.inserts).toEqual([]);
      expect(harness.state.connection).toBeUndefined();
      expect(JSON.stringify(errorSpy.mock.calls)).not.toContain("SUPERSECRET");
    } finally {
      errorSpy.mockRestore();
    }
  });

  it("leaves no partial connection when the database insert fails", async () => {
    const harness = createHarness({ insertError: new Error("insert failed") });
    const response = await request(harness.app)
      .post(`/api/v1/businesses/${BUSINESS_PUBLIC_ID}/providers/connections`)
      .set(csrfHeaders())
      .send(createBody());

    expect(response.status).toBe(500);
    expect(harness.state.connection).toBeUndefined();
    expect(JSON.stringify(harness.state.inserts)).not.toContain("SUPERSECRET");
  });

  it("preserves the previous ciphertext when credential rotation fails", async () => {
    const harness = createHarness({
      connection: connectionRow(),
      encryptError: new Error(`KMS failed while encrypting ${NEW_SECRET_KEY}`),
    });
    const response = await request(harness.app)
      .post(`${validationPath.replace("/validate", "/rotate")}`)
      .set(csrfHeaders())
      .send({ credentials: { secretKey: NEW_SECRET_KEY } });

    expect(response.status).toBe(500);
    expect(harness.state.connection?.secretCiphertext).toBe(envelope.ciphertext);
    expect(harness.state.updates).toEqual([]);
  });

  it("handles duplicate provider/environment conflicts safely", async () => {
    const harness = createHarness({
      insertError: Object.assign(new Error("duplicate connection"), {
        code: "23505",
        constraint: "provider_connections_business_provider_environment_uq",
      }),
    });
    const response = await request(harness.app)
      .post(`/api/v1/businesses/${BUSINESS_PUBLIC_ID}/providers/connections`)
      .set(csrfHeaders())
      .send(createBody());

    expect(response.status).toBe(409);
    expect(response.body.error.message).toBe(
      "A connection already exists for this provider and environment",
    );
    expect(harness.state.connection).toBeUndefined();
  });

  it("creates a Flutterwave connection with the Flutterwave KMS context", async () => {
    const harness = createHarness();
    const response = await request(harness.app)
      .post(`/api/v1/businesses/${BUSINESS_PUBLIC_ID}/providers/connections`)
      .set(csrfHeaders())
      .send({
        provider: "flutterwave",
        environment: "test",
        displayName: "Flutterwave test",
        credentials: { secretKey: FLW_SECRET_KEY },
      });

    expect(response.status).toBe(201);
    expect(response.body.data.connection.provider).toBe("flutterwave");
    expect(harness.contexts[0]).toEqual({
      businessId: BUSINESS_ID,
      connectionId: expect.stringMatching(/^[0-9A-Z]{26}$/),
      provider: "flutterwave",
    });
    const stored = harness.state.inserts.find(({ table }) => table === providerConnections);
    expect(JSON.stringify(stored?.values)).not.toContain("SUPERSECRET");
    expect(JSON.stringify(response.body)).not.toContain("SUPERSECRET");
  });

  it("validates and rotates a Flutterwave connection with the same provider context", async () => {
    const harness = createHarness({
      connection: connectionRow({ provider: "flutterwave" }),
      decrypt: async () => ({ secretKey: FLW_SECRET_KEY }),
    });
    const validated = await request(harness.app).post(validationPath).set(csrfHeaders()).send({});
    const rotated = await request(harness.app)
      .post(`${validationPath.replace("/validate", "/rotate")}`)
      .set(csrfHeaders())
      .send({ credentials: { secretKey: FLW_NEW_SECRET_KEY } });

    expect(validated.status).toBe(200);
    expect(rotated.status).toBe(200);
    expect(harness.decryptedContexts[0]).toMatchObject({ provider: "flutterwave" });
    expect(harness.contexts[0]).toMatchObject({ provider: "flutterwave" });
    expect(harness.validated).toContainEqual({ secretKey: FLW_SECRET_KEY });
    expect(harness.validated).toEqual(
      expect.arrayContaining([expect.objectContaining({ secretKey: FLW_NEW_SECRET_KEY })]),
    );
    const generated = rotated.body.data.webhook_secret_once;
    expect(generated).toMatch(/^whsec_[A-Za-z0-9_-]{43}$/);
    expect("webhook_secret_once" in rotated.body.data.connection).toBe(false);
    expect(harness.encrypt.mock.calls[0]?.[0]).toEqual({
      secretKey: FLW_NEW_SECRET_KEY,
      webhookSecret: generated,
    });
    expect(JSON.stringify(validated.body)).not.toContain("SUPERSECRET");
    expect(JSON.stringify(rotated.body)).not.toContain("SUPERSECRET");
  });

  it("creates a Flutterwave connection with both credentials in one envelope", async () => {
    const harness = createHarness();
    const response = await request(harness.app)
      .post(`/api/v1/businesses/${BUSINESS_PUBLIC_ID}/providers/connections`)
      .set(csrfHeaders())
      .send({
        provider: "flutterwave",
        environment: "test",
        displayName: "Flutterwave test",
        credentials: {
          secretKey: FLW_SECRET_KEY,
          webhookSecret: FLW_WEBHOOK_SECRET,
        },
      });

    expect(response.status).toBe(201);
    expect(harness.encrypt.mock.calls[0]?.[0]).toEqual({
      secretKey: FLW_SECRET_KEY,
      webhookSecret: FLW_WEBHOOK_SECRET,
    });
    expect(harness.contexts[0]).toMatchObject({ provider: "flutterwave" });
    const stored = harness.state.inserts.find(({ table }) => table === providerConnections);
    expect(JSON.stringify(stored?.values)).not.toContain("SUPERSECRET");
    expect(JSON.stringify(response.body)).not.toContain("SUPERSECRET");
  });

  it("reads an existing Flutterwave credential envelope without a webhook secret", async () => {
    const harness = createHarness({
      connection: connectionRow({ provider: "flutterwave" }),
      decrypt: async () => ({ secretKey: FLW_SECRET_KEY }),
    });
    const response = await request(harness.app).post(validationPath).set(csrfHeaders()).send({});

    expect(response.status).toBe(200);
    expect(harness.validated).toContainEqual({ secretKey: FLW_SECRET_KEY });
    expect(harness.validated.some((values) => "webhookSecret" in values)).toBe(false);
    expect(JSON.stringify(response.body)).not.toContain("SUPERSECRET");
  });

  it("preserves an existing Flutterwave webhook secret during API-key rotation", async () => {
    const harness = createHarness({
      connection: connectionRow({ provider: "flutterwave" }),
      decrypt: async () => ({
        secretKey: FLW_SECRET_KEY,
        webhookSecret: FLW_WEBHOOK_SECRET,
      }),
    });
    const response = await request(harness.app)
      .post(`${validationPath.replace("/validate", "/rotate")}`)
      .set(csrfHeaders())
      .send({ credentials: { secretKey: FLW_NEW_SECRET_KEY } });

    expect(response.status).toBe(200);
    expect("webhook_secret_once" in response.body.data).toBe(false);
    expect(harness.decrypt).toHaveBeenCalledTimes(1);
    expect(harness.encrypt.mock.calls[0]?.[0]).toEqual({
      secretKey: FLW_NEW_SECRET_KEY,
      webhookSecret: FLW_WEBHOOK_SECRET,
    });
    expect(harness.validated).toContainEqual({
      secretKey: FLW_NEW_SECRET_KEY,
      webhookSecret: FLW_WEBHOOK_SECRET,
    });
    expect(JSON.stringify(response.body)).not.toContain("SUPERSECRET");
  });

  it("uses an explicitly replaced Flutterwave webhook secret without decrypting the old one", async () => {
    const harness = createHarness({
      connection: connectionRow({ provider: "flutterwave" }),
      decrypt: async () => ({
        secretKey: FLW_SECRET_KEY,
        webhookSecret: FLW_WEBHOOK_SECRET,
      }),
    });
    const response = await request(harness.app)
      .post(`${validationPath.replace("/validate", "/rotate")}`)
      .set(csrfHeaders())
      .send({
        credentials: {
          secretKey: FLW_NEW_SECRET_KEY,
          webhookSecret: NEW_FLW_WEBHOOK_SECRET,
        },
      });

    expect(response.status).toBe(200);
    expect("webhook_secret_once" in response.body.data).toBe(false);
    expect(harness.decrypt).not.toHaveBeenCalled();
    expect(harness.encrypt.mock.calls[0]?.[0]).toEqual({
      secretKey: FLW_NEW_SECRET_KEY,
      webhookSecret: NEW_FLW_WEBHOOK_SECRET,
    });
    expect(JSON.stringify(response.body)).not.toContain("SUPERSECRET");
  });

  it("does not expose Flutterwave credentials in errors or logs", async () => {
    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    const harness = createHarness({
      encryptError: new Error(
        `KMS failed for ${FLW_SECRET_KEY} and ${FLW_WEBHOOK_SECRET}`,
      ),
    });
    try {
      const response = await request(harness.app)
        .post(`/api/v1/businesses/${BUSINESS_PUBLIC_ID}/providers/connections`)
        .set(csrfHeaders())
        .send({
          provider: "flutterwave",
          environment: "test",
          displayName: "Flutterwave test",
          credentials: {
            secretKey: FLW_SECRET_KEY,
            webhookSecret: FLW_WEBHOOK_SECRET,
          },
        });

      expect(response.status).toBe(500);
      expect(JSON.stringify(response.body)).not.toContain("SUPERSECRET");
      expect(JSON.stringify(errorSpy.mock.calls)).not.toContain("SUPERSECRET");
    } finally {
      errorSpy.mockRestore();
    }
  });

  it("resolves a webhook routing identifier to the owning connection without request-supplied scopes", async () => {
    const harness = createHarness({
      connection: connectionRow({
        provider: "flutterwave",
        environment: "live",
        displayName: "Flutterwave live",
      }),
    });

    const resolved = await getWebhookRoutingConnection(harness.deps, CONNECTION_PUBLIC_ID);

    expect(resolved).toMatchObject({
      id: CONNECTION_ID,
      publicId: CONNECTION_PUBLIC_ID,
      businessId: BUSINESS_ID,
      provider: "flutterwave",
      environment: "live",
      status: "active",
    });
    expect(JSON.stringify(resolved)).not.toContain("secretCiphertext");
    expect(JSON.stringify(resolved)).not.toContain("SUPERSECRET");

    await expect(
      getWebhookRoutingConnection(
        createHarness({
          connection: connectionRow({ status: "disconnected" }),
        }).deps,
        CONNECTION_PUBLIC_ID,
      ),
    ).rejects.toThrow("Connection not found");
  });
});
