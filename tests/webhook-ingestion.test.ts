import { createHash, createHmac } from "node:crypto";
import request from "supertest";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { envSchema } from "@payrail/config";
import { providerConnections, webhookEvents, type Db } from "@payrail/database";
import {
  createProviderRegistry,
  normalizeFlutterwaveEvent,
  normalizePaystackEvent,
  readAmount,
  type ProviderEnvironment,
  type ProviderName,
} from "@payrail/providers";
import type { ProviderCredentialDecryptor } from "@payrail/provider-credentials/decrypt";
import type {
  EncryptedProviderCredentials,
  ProviderCredentialContext,
} from "@payrail/provider-credentials";
import { createApp } from "../apps/api/src/app";
import { createWebhookUrl } from "../apps/api/src/modules/providers/webhook-url";
import { createWebhookCredentialCache } from "../apps/api/src/modules/providers/webhook-credential-cache";
import {
  ingestProviderWebhook,
  type WebhookIngressDependencies,
} from "../apps/api/src/modules/providers/webhook-ingestion.service";

const PAYSTACK_SECRET = "sk_test_SUPERSECRET_WEBHOOK";
const PAYSTACK_WEBHOOK_SECRET = "whsec_SUPERSECRET_SIGNING";
const FLW_SECRET = "FLWSECK_TEST-SUPERSECRET_WEBHOOK";
const FLW_WEBHOOK_SECRET = "flw-webhook-secret-hash";
const BUSINESS_ID = "01J00000000000000000000001";
const CONNECTION_ID = "01J00000000000000000000002";
const PAYSTACK_PUBLIC_ID = "PAY1ABC";
const FLUTTERWAVE_PUBLIC_ID = "FLW1ABC";

type ConnectionStatus = "active" | "paused" | "disconnected";
type UnknownRow = Record<string, unknown>;

interface ConnectionRow {
  id: string;
  publicId: string;
  businessId: string;
  provider: ProviderName;
  environment: ProviderEnvironment;
  status: ConnectionStatus;
  secretCiphertext: string;
  encryptedDataKey: string;
  kmsKeyArn: string;
  updatedAt: Date;
}

interface FakeState {
  connection: ConnectionRow;
  inserts: UnknownRow[];
  dedupeKeys: Set<string>;
  publicIds: Set<string>;
  conflictPublicIds: Set<string>;
  failInsert?: Error;
  failRoutingRead?: Error;
  failCredentialRead?: Error;
  transactionCount: number;
  conflictTargets: unknown[];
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

function createState(overrides: Partial<ConnectionRow> = {}): FakeState {
  return {
    connection: {
      id: CONNECTION_ID,
      publicId: PAYSTACK_PUBLIC_ID,
      businessId: BUSINESS_ID,
      provider: "paystack",
      environment: "test",
      status: "active",
      secretCiphertext: "encrypted-envelope",
      encryptedDataKey: "wrapped-key",
      kmsKeyArn: "alias/payrail-provider-credentials-test",
      updatedAt: new Date("2026-01-01T00:00:00.000Z"),
      ...overrides,
    },
    inserts: [],
    dedupeKeys: new Set(),
    publicIds: new Set(),
    conflictPublicIds: new Set(),
    transactionCount: 0,
    conflictTargets: [],
  };
}

function createFakeDb(state: FakeState): Db {
  const writer = {
    insert: (table: unknown) => {
      let values: UnknownRow = {};
      const chain = {
        values: (row: UnknownRow) => {
          values = { ...row };
          return chain;
        },
        onConflictDoNothing: (options?: unknown) => {
          state.conflictTargets.push(options);
          return chain;
        },
        returning: async () => {
          if (table !== webhookEvents) throw new Error("Unexpected insert table");
          if (state.failInsert) throw state.failInsert;
          if (state.conflictPublicIds.has(String(values.publicId))) {
            const error = new Error("duplicate public id") as Error & {
              code?: string;
              constraint?: string;
            };
            error.code = "23505";
            error.constraint = "webhook_events_public_id_uq";
            throw error;
          }
          if (state.dedupeKeys.has(String(values.dedupeKey))) return [];
          state.inserts.push(values);
          state.dedupeKeys.add(String(values.dedupeKey));
          state.publicIds.add(String(values.publicId));
          return [{ id: values.id }];
        },
      };
      return chain;
    },
  };

  const db = {
    select: () => {
      let table: unknown;
      let filters: Record<string, unknown> = {};
      const chain = {
        from: (selectedTable: unknown) => {
          table = selectedTable;
          return chain;
        },
        where: (condition: unknown) => {
          filters = extractFilters(condition);
          return chain;
        },
        limit: async () => {
          if (table !== providerConnections) return [];
          if (state.failRoutingRead && filters.public_id !== undefined) throw state.failRoutingRead;
          if (state.failCredentialRead && filters.id !== undefined) throw state.failCredentialRead;
          const row = state.connection;
          if (filters.id !== undefined && row.id !== filters.id) return [];
          if (filters.business_id !== undefined && row.businessId !== filters.business_id) return [];
          if (filters.public_id !== undefined && row.publicId !== filters.public_id) return [];
          return [row];
        },
      };
      return chain;
    },
    insert: writer.insert,
    transaction: async (callback: (tx: Db) => Promise<unknown>) => {
      state.transactionCount += 1;
      return callback(writer as unknown as Db);
    },
  };

  return db as unknown as Db;
}

function idSequence(values: string[]): () => string {
  let index = 0;
  return () => values[index++] ?? "EVT9999";
}

interface HarnessOptions {
  provider?: "paystack" | "flutterwave";
  environment?: ProviderEnvironment;
  status?: ConnectionStatus;
  credentials?: { secretKey: string; webhookSecret?: string };
  generatePublicId?: () => string;
  failInsert?: Error;
  failRoutingRead?: Error;
  failCredentialRead?: Error;
  normalizeThrows?: boolean;
}

function createHarness(options: HarnessOptions = {}) {
  const provider = options.provider ?? "paystack";
  const state = createState({
    provider,
    environment: options.environment ?? "test",
    status: options.status ?? "active",
    publicId: provider === "paystack" ? PAYSTACK_PUBLIC_ID : FLUTTERWAVE_PUBLIC_ID,
  });
  state.failInsert = options.failInsert;
  state.failRoutingRead = options.failRoutingRead;
  state.failCredentialRead = options.failCredentialRead;
  const db = createFakeDb(state);
  const credentials = options.credentials ?? {
    secretKey: provider === "paystack" ? PAYSTACK_SECRET : FLW_SECRET,
    webhookSecret: provider === "paystack" ? PAYSTACK_WEBHOOK_SECRET : FLW_WEBHOOK_SECRET,
  };
  const decrypt = vi.fn(
    async (
      _envelope: EncryptedProviderCredentials,
      _context: ProviderCredentialContext,
    ) => credentials,
  );
  const decryptor: ProviderCredentialDecryptor = { decrypt };
  const baseRegistry = createProviderRegistry();
  const baseAdapter = baseRegistry.getAdapter(provider)!;
  const registry = options.normalizeThrows
    ? {
        ...baseRegistry,
        getAdapter: (name: ProviderName) =>
          name === provider
            ? {
                ...baseAdapter,
                normalizeEvent: () => {
                  throw new Error("normalizer_secret_marker");
                },
              }
            : baseRegistry.getAdapter(name),
      }
    : baseRegistry;
  let publicIdIndex = 0;
  const deps: WebhookIngressDependencies = {
    db,
    decryptor,
    registry,
    credentialCache: createWebhookCredentialCache(),
    generatePublicId:
      options.generatePublicId ??
      (() => `EVT${String(++publicIdIndex).padStart(4, "0")}`),
  };
  const app = createApp({
    env: envSchema.parse({ NODE_ENV: "test", API_BASE_URL: "https://api.payrail.test" }),
    webhookIngress: deps,
  });

  return { app, state, db, decrypt, deps };
}

function paystackHeaders(
  rawBody: Buffer,
  options: { secret?: string; timestamp?: number } = {},
): Record<string, string> {
  const timestamp = options.timestamp ?? Math.floor(Date.now() / 1000);
  const signature = createHmac("sha512", options.secret ?? PAYSTACK_WEBHOOK_SECRET)
    .update(`${timestamp}.`)
    .update(rawBody)
    .digest("hex");
  return { "paystack-signature": `t=${timestamp},v1=whk_test:${signature}` };
}

function legacyPaystackHeader(rawBody: Buffer, secret = PAYSTACK_SECRET): string {
  return createHmac("sha512", secret).update(rawBody).digest("hex");
}

function postWebhook(
  app: ReturnType<typeof createApp>,
  provider: "paystack" | "flutterwave",
  environment: ProviderEnvironment,
  publicId: string,
  rawBody: Buffer,
  headers: Record<string, string> = {},
) {
  return request(app)
    .post(`/webhooks/${provider}/${environment}/${publicId}`)
    .set("content-type", "application/json")
    .set("x-request-id", headers["x-request-id"] ?? "req-webhook-test")
    .set(headers)
    // Supertest JSON-serializes Buffer inputs; send the exact string bytes.
    .send(rawBody.toString("utf8"));
}

function flutterwaveV4Header(
  rawBody: Buffer,
  secret = FLW_WEBHOOK_SECRET,
): string {
  return createHmac("sha256", secret).update(rawBody).digest("base64");
}

function capturedLogLines(): Array<Record<string, unknown>> {
  const calls = [
    ...vi.mocked(console.info).mock.calls,
    ...vi.mocked(console.warn).mock.calls,
    ...vi.mocked(console.error).mock.calls,
  ];
  return calls.map((call) => JSON.parse(String(call[0])) as Record<string, unknown>);
}

beforeEach(() => {
  vi.spyOn(console, "info").mockImplementation(() => {});
  vi.spyOn(console, "warn").mockImplementation(() => {});
  vi.spyOn(console, "error").mockImplementation(() => {});
});

afterEach(() => {
  vi.restoreAllMocks();
});

describe("provider webhook URL generation", () => {
  const env = envSchema.parse({
    NODE_ENV: "production",
    API_BASE_URL: "https://api.payrail.test/",
  });

  it("uses the configured API origin with the public ID for every route shape", () => {
    expect(
      createWebhookUrl(env, {
        provider: "paystack",
        environment: "test",
        publicId: PAYSTACK_PUBLIC_ID,
      }),
    ).toBe(`https://api.payrail.test/webhooks/paystack/test/${PAYSTACK_PUBLIC_ID}`);
    expect(
      createWebhookUrl(env, {
        provider: "paystack",
        environment: "live",
        publicId: PAYSTACK_PUBLIC_ID,
      }),
    ).toBe(`https://api.payrail.test/webhooks/paystack/live/${PAYSTACK_PUBLIC_ID}`);
    expect(
      createWebhookUrl(env, {
        provider: "flutterwave",
        environment: "test",
        publicId: FLUTTERWAVE_PUBLIC_ID,
      }),
    ).toBe(`https://api.payrail.test/webhooks/flutterwave/test/${FLUTTERWAVE_PUBLIC_ID}`);
    expect(
      createWebhookUrl(env, {
        provider: "flutterwave",
        environment: "live",
        publicId: FLUTTERWAVE_PUBLIC_ID,
      }),
    ).toBe(`https://api.payrail.test/webhooks/flutterwave/live/${FLUTTERWAVE_PUBLIC_ID}`);
  });

  it("preserves an API base URL path prefix", () => {
    const env = envSchema.parse({ NODE_ENV: "production", API_BASE_URL: "https://api.payrail.test/payrail" });

    expect(
      createWebhookUrl(env, {
        provider: "flutterwave",
        environment: "live",
        publicId: FLUTTERWAVE_PUBLIC_ID,
      }),
    ).toBe(`https://api.payrail.test/payrail/webhooks/flutterwave/live/${FLUTTERWAVE_PUBLIC_ID}`);
  });

  it("requires an explicit API origin in production", () => {
    expect(() =>
      createWebhookUrl(
        envSchema.parse({ NODE_ENV: "production" }),
        {
          provider: "paystack",
          environment: "live",
          publicId: PAYSTACK_PUBLIC_ID,
        },
      ),
    ).toThrow("API_BASE_URL is required");
  });
});

describe("Paystack webhook ingestion", () => {
  it("verifies the timestamped signature, commits the exact bytes, and normalizes the event", async () => {
    const { app, state, decrypt } = createHarness();
    const raw = Buffer.from(
      '{ "event" : "charge.success", "data" : { "id" : "CHG_1", "reference" : "REF_1" } }',
    );
    const response = await postWebhook(
      app,
      "paystack",
      "test",
      PAYSTACK_PUBLIC_ID,
      raw,
      paystackHeaders(raw),
    );

    expect(response.status).toBe(200);
    expect(response.body.data).toMatchObject({
      received: true,
      event_type: "charge.success",
      category: "payment.succeeded",
      duplicate: false,
    });
    expect(state.inserts).toHaveLength(1);
    const row = state.inserts[0];
    expect(Buffer.isBuffer(row.rawBody)).toBe(true);
    expect((row.rawBody as Buffer).equals(raw)).toBe(true);
    expect(row.payload).toEqual(JSON.parse(raw.toString("utf8")));
    expect(row).toMatchObject({
      businessId: BUSINESS_ID,
      connectionId: CONNECTION_ID,
      provider: "paystack",
      environment: "test",
      eventType: "charge.success",
      providerEventId: "CHG_1",
      dedupeKey: "charge.success:CHG_1",
    });
    expect(decrypt).toHaveBeenCalledWith(
      expect.objectContaining({
        ciphertext: "encrypted-envelope",
        encryptedDataKey: "wrapped-key",
        keyId: "alias/payrail-provider-credentials-test",
      }),
      expect.objectContaining({
        businessId: BUSINESS_ID,
        connectionId: CONNECTION_ID,
        provider: "paystack",
      }),
    );
  });

  it("accepts any matching v1 signature during signing-secret rotation", async () => {
    const { app, state } = createHarness();
    const raw = Buffer.from(JSON.stringify({ event: "charge.success", data: { id: "CHG_2" } }));
    const timestamp = Math.floor(Date.now() / 1000);
    const valid = createHmac("sha512", PAYSTACK_WEBHOOK_SECRET)
      .update(`${timestamp}.`)
      .update(raw)
      .digest("hex");
    const header = `t=${timestamp},v1=whk_old:${"0".repeat(128)},v1=whk_new:${valid}`;

    const response = await postWebhook(app, "paystack", "test", PAYSTACK_PUBLIC_ID, raw, {
      "paystack-signature": header,
    });

    expect(response.status).toBe(200);
    expect(state.inserts).toHaveLength(1);
  });

  it("rejects stale timestamps and invalid signatures without persisting a row", async () => {
    const staleHarness = createHarness();
    const raw = Buffer.from(JSON.stringify({ event: "charge.success", data: { id: "CHG_3" } }));
    const stale = await postWebhook(
      staleHarness.app,
      "paystack",
      "test",
      PAYSTACK_PUBLIC_ID,
      raw,
      paystackHeaders(raw, { timestamp: Math.floor(Date.now() / 1000) - 301 }),
    );
    expect(stale.status).toBe(401);
    expect(staleHarness.state.inserts).toHaveLength(0);

    const invalidHarness = createHarness();
    const invalid = await postWebhook(
      invalidHarness.app,
      "paystack",
      "test",
      PAYSTACK_PUBLIC_ID,
      raw,
      { "paystack-signature": `t=${Math.floor(Date.now() / 1000)},v1=whk_test:${"0".repeat(128)}` },
    );
    expect(invalid.status).toBe(401);
    expect(invalidHarness.state.inserts).toHaveLength(0);
  });

  it("supports the legacy secret-key HMAC only when no signing secret is stored", async () => {
    const { app, state } = createHarness({ credentials: { secretKey: PAYSTACK_SECRET } });
    const raw = Buffer.from(JSON.stringify({ event: "charge.success", data: { id: "CHG_4" } }));

    const accepted = await postWebhook(app, "paystack", "test", PAYSTACK_PUBLIC_ID, raw, {
      "x-paystack-signature": legacyPaystackHeader(raw),
    });
    expect(accepted.status).toBe(200);
    expect(state.inserts).toHaveLength(1);

    const wrongKey = createHarness({ credentials: { secretKey: PAYSTACK_SECRET } });
    const rejected = await postWebhook(
      wrongKey.app,
      "paystack",
      "test",
      PAYSTACK_PUBLIC_ID,
      raw,
      { "x-paystack-signature": legacyPaystackHeader(raw, "sk_test_wrong") },
    );
    expect(rejected.status).toBe(401);
    expect(wrongKey.state.inserts).toHaveLength(0);
  });

  it("covers the full Paystack header matrix over HTTP", async () => {
    const now = Math.floor(Date.now() / 1000);
    const stored = createHarness();
    const noSigningSecret = createHarness({ credentials: { secretKey: PAYSTACK_SECRET } });
    const observed: Record<string, number> = {};

    const postCase = async (
      key: string,
      harness: ReturnType<typeof createHarness>,
      eventId: string,
      headers: (raw: Buffer) => Record<string, string>,
    ) => {
      const raw = Buffer.from(
        JSON.stringify({ event: "charge.success", data: { id: eventId } }),
      );
      const response = await postWebhook(
        harness.app,
        "paystack",
        "test",
        PAYSTACK_PUBLIC_ID,
        raw,
        headers(raw),
      );
      observed[key] = response.status;
    };

    await postCase("a", stored, "MATRIX_A", (raw) => paystackHeaders(raw));
    await postCase("b", stored, "MATRIX_B", (raw) => ({
      "paystack-signature": `t=${now},v1=whk_test:${"0".repeat(128)}`,
      "x-paystack-signature": legacyPaystackHeader(raw),
    }));
    await postCase("c", stored, "MATRIX_C", (raw) => ({
      "x-paystack-signature": legacyPaystackHeader(raw),
    }));
    await postCase("d", stored, "MATRIX_D", (raw) =>
      paystackHeaders(raw, { timestamp: now - 301 }),
    );

    await postCase("e", noSigningSecret, "MATRIX_E", (raw) => ({
      "x-paystack-signature": legacyPaystackHeader(raw),
    }));
    await postCase("f", noSigningSecret, "MATRIX_F", (raw) => ({
      "paystack-signature": `t=${now},v1=whk_test:${"0".repeat(128)}`,
      "x-paystack-signature": legacyPaystackHeader(raw),
    }));
    await postCase("g", noSigningSecret, "MATRIX_G", (raw) => paystackHeaders(raw));

    expect(observed).toEqual({
      a: 200,
      b: 401,
      c: 401,
      d: 401,
      e: 200,
      f: 200,
      g: 401,
    });
    expect(stored.state.inserts).toHaveLength(1);
    expect(noSigningSecret.state.inserts).toHaveLength(2);
  });

  it("uses the legacy path when a Paystack connection has no stored signing secret", async () => {
    const { app, state } = createHarness({ credentials: { secretKey: PAYSTACK_SECRET } });
    const raw = Buffer.from(
      JSON.stringify({ event: "charge.success", data: { id: "LEGACY_CREATED" } }),
    );

    const response = await postWebhook(app, "paystack", "test", PAYSTACK_PUBLIC_ID, raw, {
      "x-paystack-signature": legacyPaystackHeader(raw),
    });

    expect(response.status).toBe(200);
    expect(response.body.data).toMatchObject({
      event_type: "charge.success",
      category: "payment.succeeded",
      duplicate: false,
    });
    expect(state.inserts).toHaveLength(1);
  });

  it("resolves Paystack test and live signing secrets strictly from the matched row", async () => {
    const raw = Buffer.from(JSON.stringify({ event: "charge.success", data: { id: "ENV_1" } }));
    const live = createHarness({
      environment: "live",
      credentials: {
        secretKey: PAYSTACK_SECRET,
        webhookSecret: "whsec_LIVE_ONLY",
      },
    });
    const wrongSecret = await postWebhook(
      live.app,
      "paystack",
      "live",
      PAYSTACK_PUBLIC_ID,
      raw,
      paystackHeaders(raw),
    );
    expect(wrongSecret.status).toBe(401);
    expect(live.state.inserts).toHaveLength(0);

    const correct = await postWebhook(
      live.app,
      "paystack",
      "live",
      PAYSTACK_PUBLIC_ID,
      raw,
      paystackHeaders(raw, { secret: "whsec_LIVE_ONLY" }),
    );
    expect(correct.status).toBe(200);
    expect(live.state.inserts).toHaveLength(1);
  });

  it("keeps charges and refunds distinct even when they share a resource ID", async () => {
    const { app, state } = createHarness();
    const charge = Buffer.from(JSON.stringify({ event: "charge.success", data: { id: "SAME_1" } }));
    const refund = Buffer.from(
      JSON.stringify({ event: "refund.processed", data: { id: "SAME_1" } }),
    );

    const chargeResponse = await postWebhook(
      app,
      "paystack",
      "test",
      PAYSTACK_PUBLIC_ID,
      charge,
      paystackHeaders(charge),
    );
    const refundResponse = await postWebhook(
      app,
      "paystack",
      "test",
      PAYSTACK_PUBLIC_ID,
      refund,
      paystackHeaders(refund),
    );

    expect(chargeResponse.status).toBe(200);
    expect(refundResponse.status).toBe(200);
    expect(refundResponse.body.data.category).toBe("refund");
    expect(state.inserts).toHaveLength(2);
    expect(state.inserts.map((row) => row.dedupeKey)).toEqual([
      "charge.success:SAME_1",
      "refund.processed:SAME_1",
    ]);
  });

  it("returns 200 for a duplicate delivery but inserts only once", async () => {
    const { app, state } = createHarness();
    const raw = Buffer.from(JSON.stringify({ event: "charge.success", data: { id: "CHG_5" } }));
    const headers = paystackHeaders(raw);

    const first = await postWebhook(app, "paystack", "test", PAYSTACK_PUBLIC_ID, raw, headers);
    const second = await postWebhook(app, "paystack", "test", PAYSTACK_PUBLIC_ID, raw, headers);

    expect(first.status).toBe(200);
    expect(first.body.data.duplicate).toBe(false);
    expect(second.status).toBe(200);
    expect(second.body.data.duplicate).toBe(true);
    expect(second.body.data).not.toHaveProperty("event_id");
    expect(second.body.data).not.toHaveProperty("event_public_id");
    expect(state.inserts).toHaveLength(1);
    expect(second.body.data.event_id ?? second.body.data.event_public_id).toBeUndefined();
  });

  it("persists unknown event types as unclassified", async () => {
    const { app, state } = createHarness();
    const raw = Buffer.from(JSON.stringify({ event: "brand.new", data: { id: "NEW_1" } }));

    const response = await postWebhook(
      app,
      "paystack",
      "test",
      PAYSTACK_PUBLIC_ID,
      raw,
      paystackHeaders(raw),
    );

    expect(response.status).toBe(200);
    expect(response.body.data).toMatchObject({
      event_type: "brand.new",
      category: "unclassified",
    });
    expect(state.inserts).toHaveLength(1);
  });

  it("rejects malformed JSON only after signature verification", async () => {
    const { app, state } = createHarness();
    const raw = Buffer.from('{ "event" : broken');

    const badSignature = await postWebhook(app, "paystack", "test", PAYSTACK_PUBLIC_ID, raw, {
      "paystack-signature": `t=${Math.floor(Date.now() / 1000)},v1=whk_test:${"0".repeat(128)}`,
    });
    expect(badSignature.status).toBe(401);

    const validSignature = await postWebhook(
      app,
      "paystack",
      "test",
      PAYSTACK_PUBLIC_ID,
      raw,
      paystackHeaders(raw),
    );
    expect(validSignature.status).toBe(400);
    expect(validSignature.body.error.code).toBe("bad_request");
    expect(state.inserts).toHaveLength(0);
  });

  it("uses a SHA-256 raw-body fallback when no provider resource ID exists", async () => {
    const { deps, state } = createHarness();
    const raw = Buffer.from('{"event":"charge.success","data":{}}');
    const result = await ingestProviderWebhook(deps, {
      provider: "paystack",
      environment: "test",
      publicId: PAYSTACK_PUBLIC_ID,
      rawBody: raw,
      headers: paystackHeaders(raw),
      requestId: "req-direct",
    });

    const hash = createHash("sha256").update(raw).digest("hex");
    expect(result.eventType).toBe("charge.success");
    expect(state.inserts[0].dedupeKey).toBe(`charge.success:raw:${hash}`);
  });

  it("retries a public-ID collision without losing the verified event", async () => {
    const { state, deps } = createHarness({
      generatePublicId: idSequence(["EVT0001", "EVT0001", "EVT0002"]),
    });
    state.conflictPublicIds.add("EVT0001");
    const raw = Buffer.from(JSON.stringify({ event: "charge.success", data: { id: "CHG_6" } }));

    const result = await ingestProviderWebhook(deps, {
      provider: "paystack",
      environment: "test",
      publicId: PAYSTACK_PUBLIC_ID,
      rawBody: raw,
      headers: paystackHeaders(raw),
      requestId: "req-direct",
    });

    expect(result.eventPublicId).toBe("EVT0002");
    expect(state.inserts).toHaveLength(1);
    expect(state.inserts[0].publicId).toBe("EVT0002");
  });
});

describe("Flutterwave webhook ingestion", () => {
  it("compares verif-hash with the encrypted webhook secret, not the API key", async () => {
    const { app, state } = createHarness({ provider: "flutterwave" });
    const raw = Buffer.from(
      JSON.stringify({
        event: "charge.completed",
        data: { id: 12345, tx_ref: "TX_1", status: "successful", amount: 5000, currency: "NGN" },
      }),
    );

    const accepted = await postWebhook(
      app,
      "flutterwave",
      "test",
      FLUTTERWAVE_PUBLIC_ID,
      raw,
      { "verif-hash": FLW_WEBHOOK_SECRET },
    );
    expect(accepted.status).toBe(200);
    expect(accepted.body.data).toMatchObject({
      event_type: "charge.completed",
      category: "payment.succeeded",
      duplicate: false,
    });
    expect(state.inserts).toHaveLength(1);
    expect(state.inserts[0]).toMatchObject({
      provider: "flutterwave",
      providerEventId: "12345",
      dedupeKey: "charge.completed:12345:status=successful",
    });

    const apiKeyOnly = createHarness({
      provider: "flutterwave",
      credentials: { secretKey: FLW_WEBHOOK_SECRET },
    });
    const rejected = await postWebhook(
      apiKeyOnly.app,
      "flutterwave",
      "test",
      FLUTTERWAVE_PUBLIC_ID,
      raw,
      { "verif-hash": FLW_WEBHOOK_SECRET },
    );
    expect(rejected.status).toBe(401);
    expect(apiKeyOnly.state.inserts).toHaveLength(0);
  });

  it("rejects a missing webhook secret or missing verif-hash", async () => {
    const noSecret = createHarness({
      provider: "flutterwave",
      credentials: { secretKey: FLW_SECRET },
    });
    const raw = Buffer.from(JSON.stringify({ event: "charge.completed", data: { id: 1 } }));
    const missingSecret = await postWebhook(
      noSecret.app,
      "flutterwave",
      "test",
      FLUTTERWAVE_PUBLIC_ID,
      raw,
      { "verif-hash": FLW_WEBHOOK_SECRET },
    );
    expect(missingSecret.status).toBe(401);
    expect(noSecret.state.inserts).toHaveLength(0);

    const missingHeader = createHarness({ provider: "flutterwave" });
    const response = await postWebhook(
      missingHeader.app,
      "flutterwave",
      "test",
      FLUTTERWAVE_PUBLIC_ID,
      raw,
    );
    expect(response.status).toBe(401);
    expect(missingHeader.state.inserts).toHaveLength(0);
  });

  it("enforces the Flutterwave v4 signature matrix without verif-hash fallback", async () => {
    const raw = Buffer.from(
      JSON.stringify({
        event: "charge.completed",
        data: { id: "V4_1", status: "successful" },
      }),
    );
    const validV4 = { "flutterwave-signature": flutterwaveV4Header(raw) };
    const invalidV4 = {
      "flutterwave-signature": flutterwaveV4Header(raw, "flw-wrong-secret"),
      "verif-hash": FLW_WEBHOOK_SECRET,
    };

    const v4Only = createHarness({ provider: "flutterwave" });
    const accepted = await postWebhook(
      v4Only.app,
      "flutterwave",
      "test",
      FLUTTERWAVE_PUBLIC_ID,
      raw,
      validV4,
    );
    expect(accepted.status).toBe(200);
    expect(v4Only.state.inserts).toHaveLength(1);

    const downgrade = createHarness({ provider: "flutterwave" });
    const rejected = await postWebhook(
      downgrade.app,
      "flutterwave",
      "test",
      FLUTTERWAVE_PUBLIC_ID,
      raw,
      invalidV4,
    );
    expect(rejected.status).toBe(401);
    expect(downgrade.state.inserts).toHaveLength(0);

    const tampered = createHarness({ provider: "flutterwave" });
    const changed = Buffer.from(raw.toString("utf8").replace("V4_1", "V4_2"));
    const tamperedResponse = await postWebhook(
      tampered.app,
      "flutterwave",
      "test",
      FLUTTERWAVE_PUBLIC_ID,
      changed,
      validV4,
    );
    expect(tamperedResponse.status).toBe(401);
    expect(tampered.state.inserts).toHaveLength(0);

    const legacy = createHarness({ provider: "flutterwave" });
    const legacyAccepted = await postWebhook(
      legacy.app,
      "flutterwave",
      "test",
      FLUTTERWAVE_PUBLIC_ID,
      raw,
      { "verif-hash": FLW_WEBHOOK_SECRET },
    );
    expect(legacyAccepted.status).toBe(200);
    expect(legacy.state.inserts).toHaveLength(1);
  });

  it("deduplicates Flutterwave payment events by data.id", async () => {
    const { app, state } = createHarness({ provider: "flutterwave" });
    const raw = Buffer.from(JSON.stringify({ event: "charge.completed", data: { id: 54321 } }));
    const headers = { "verif-hash": FLW_WEBHOOK_SECRET };

    const first = await postWebhook(
      app,
      "flutterwave",
      "test",
      FLUTTERWAVE_PUBLIC_ID,
      raw,
      headers,
    );
    const second = await postWebhook(
      app,
      "flutterwave",
      "test",
      FLUTTERWAVE_PUBLIC_ID,
      raw,
      headers,
    );

    expect(first.status).toBe(200);
    expect(second.status).toBe(200);
    expect(second.body.data.duplicate).toBe(true);
    expect(second.body.data).not.toHaveProperty("event_id");
    expect(second.body.data).not.toHaveProperty("event_public_id");
    expect(state.inserts).toHaveLength(1);
    expect(state.inserts[0].dedupeKey).toBe("charge.completed:54321");
  });

  it("keeps Flutterwave status changes for one transaction as separate events", async () => {
    const { app, state } = createHarness({ provider: "flutterwave" });
    const headers = { "verif-hash": FLW_WEBHOOK_SECRET };
    const statuses = ["failed", "pending", "successful", "successful"];
    const duplicates: boolean[] = [];

    for (const status of statuses) {
      const raw = Buffer.from(
        JSON.stringify({
          event: "charge.completed",
          data: { id: "STATUS_CHANGE_1", status },
        }),
      );
      const response = await postWebhook(
        app,
        "flutterwave",
        "test",
        FLUTTERWAVE_PUBLIC_ID,
        raw,
        headers,
      );
      expect(response.status).toBe(200);
      expect(response.body.data.event_type).toBe("charge.completed");
      duplicates.push(response.body.data.duplicate);
    }

    // A repeated delivery of the same status is still a duplicate; a changed
    // status for the same transaction is a new, separately stored event.
    expect(duplicates).toEqual([false, false, false, true]);
    expect(state.inserts).toHaveLength(3);
    expect(state.inserts.map((row) => row.dedupeKey)).toEqual([
      "charge.completed:STATUS_CHANGE_1:status=failed",
      "charge.completed:STATUS_CHANGE_1:status=pending",
      "charge.completed:STATUS_CHANGE_1:status=successful",
    ]);
    expect(
      state.inserts.map(
        (row) => (row.payload as { data: { status: string } }).data.status,
      ),
    ).toEqual(["failed", "pending", "successful"]);
  });
});

describe("webhook ingress security and routing", () => {
  it("ignores payload and query overrides by validating URL provider and environment against the connection", async () => {
    const mismatchedProvider = createHarness();
    const raw = Buffer.from(
      JSON.stringify({ event: "charge.success", data: { id: "ROUTE_1" }, provider: "flutterwave", environment: "live" }),
    );
    const wrongProvider = await postWebhook(
      mismatchedProvider.app,
      "flutterwave",
      "test",
      PAYSTACK_PUBLIC_ID,
      raw,
      paystackHeaders(raw),
    );
    expect(wrongProvider.status).toBe(401);
    expect(mismatchedProvider.state.inserts).toHaveLength(0);
    expect(mismatchedProvider.decrypt).not.toHaveBeenCalled();

    const mismatchedEnvironment = createHarness();
    const wrongEnvironment = await postWebhook(
      mismatchedEnvironment.app,
      "paystack",
      "live",
      PAYSTACK_PUBLIC_ID,
      raw,
      paystackHeaders(raw),
    );
    expect(wrongEnvironment.status).toBe(401);
    expect(mismatchedEnvironment.state.inserts).toHaveLength(0);
    expect(mismatchedEnvironment.decrypt).not.toHaveBeenCalled();
  });

  it("rejects inactive and unknown connections without touching credentials", async () => {
    const inactive = createHarness({ status: "paused" });
    const raw = Buffer.from(JSON.stringify({ event: "charge.success", data: { id: "ROUTE_2" } }));
    const paused = await postWebhook(
      inactive.app,
      "paystack",
      "test",
      PAYSTACK_PUBLIC_ID,
      raw,
      paystackHeaders(raw),
    );
    expect(paused.status).toBe(401);
    expect(inactive.state.inserts).toHaveLength(0);
    expect(inactive.decrypt).not.toHaveBeenCalled();

    const unknown = createHarness();
    const notFound = await postWebhook(
      unknown.app,
      "paystack",
      "test",
      "NOPE123",
      raw,
      paystackHeaders(raw),
    );
    expect(notFound.status).toBe(401);
    expect(unknown.state.inserts).toHaveLength(0);
  });

  it("rejects missing signatures and oversized bodies before persistence", async () => {
    const missing = createHarness();
    const raw = Buffer.from(JSON.stringify({ event: "charge.success", data: { id: "SIZE_1" } }));
    const noSignature = await postWebhook(
      missing.app,
      "paystack",
      "test",
      PAYSTACK_PUBLIC_ID,
      raw,
    );
    expect(noSignature.status).toBe(401);
    expect(missing.state.inserts).toHaveLength(0);

    const oversized = createHarness();
    const largeBody = Buffer.alloc(1024 * 1024 + 1, 0x61);
    const tooLarge = await postWebhook(
      oversized.app,
      "paystack",
      "test",
      PAYSTACK_PUBLIC_ID,
      largeBody,
      paystackHeaders(largeBody),
    );
    expect(tooLarge.status).toBe(413);
    expect(oversized.state.inserts).toHaveLength(0);
  });

  it("returns 5xx only for persistence failures", async () => {
    const { app, state } = createHarness({
      failInsert: new Error("database unavailable"),
    });
    const raw = Buffer.from(JSON.stringify({ event: "charge.success", data: { id: "DB_1" } }));

    const response = await postWebhook(
      app,
      "paystack",
      "test",
      PAYSTACK_PUBLIC_ID,
      raw,
      paystackHeaders(raw),
    );

    expect(response.status).toBe(500);
    expect(response.body.error.code).toBe("internal_error");
    expect(state.inserts).toHaveLength(0);
  });

  it("runs each insertion in a short database transaction", async () => {
    const { app, state } = createHarness();
    const raw = Buffer.from(JSON.stringify({ event: "charge.success", data: { id: "TX_1" } }));

    const response = await postWebhook(
      app,
      "paystack",
      "test",
      PAYSTACK_PUBLIC_ID,
      raw,
      paystackHeaders(raw),
    );

    expect(response.status).toBe(200);
    expect(state.transactionCount).toBe(1);
    expect(state.conflictTargets).toHaveLength(1);
  });
});

describe("webhook infrastructure failures", () => {
  const raw = () => Buffer.from(JSON.stringify({ event: "charge.success", data: { id: "INFRA_1" } }));

  it("returns 5xx for a routing lookup failure without leaking details", async () => {
    const marker = "routing_secret_marker";
    const { app, state } = createHarness({ failRoutingRead: new Error(marker) });
    const body = raw();
    const response = await postWebhook(app, "paystack", "test", PAYSTACK_PUBLIC_ID, body, paystackHeaders(body));

    expect(response.status).toBeGreaterThanOrEqual(500);
    expect(response.body.error.code).toBe("internal_error");
    expect(state.inserts).toHaveLength(0);
    const logs = capturedLogLines();
    expect(logs.some((line) => line.event === "webhook.infrastructure_error" && line.outcome === "infrastructure_error")).toBe(true);
    expect(JSON.stringify(logs)).not.toContain(marker);
  });

  it("returns 5xx for a credential fetch failure without leaking details", async () => {
    const marker = "credential_secret_marker";
    const { app, state } = createHarness({ failCredentialRead: new Error(marker) });
    const body = raw();
    const response = await postWebhook(app, "paystack", "test", PAYSTACK_PUBLIC_ID, body, paystackHeaders(body));

    expect(response.status).toBeGreaterThanOrEqual(500);
    expect(response.body.error.code).toBe("internal_error");
    expect(state.inserts).toHaveLength(0);
    const logs = capturedLogLines();
    expect(logs.some((line) => line.event === "webhook.infrastructure_error" && line.connectionId === CONNECTION_ID)).toBe(true);
    expect(JSON.stringify(logs)).not.toContain(marker);
  });

  it("returns 5xx for a decryptor failure and does not cache the failure", async () => {
    const marker = "kms_secret_marker";
    const { app, state, decrypt } = createHarness();
    decrypt.mockRejectedValueOnce(new Error(marker));
    const body = raw();
    const headers = paystackHeaders(body);

    const failed = await postWebhook(app, "paystack", "test", PAYSTACK_PUBLIC_ID, body, headers);
    expect(failed.status).toBeGreaterThanOrEqual(500);
    expect(state.inserts).toHaveLength(0);

    const retry = await postWebhook(app, "paystack", "test", PAYSTACK_PUBLIC_ID, body, headers);
    expect(retry.status).toBe(200);
    expect(state.inserts).toHaveLength(1);
    expect(decrypt).toHaveBeenCalledTimes(2);
    expect(JSON.stringify(capturedLogLines())).not.toContain(marker);
  });
});

describe("webhook credential cache", () => {
  it("reuses a decrypted credential for the same connection revision", async () => {
    const { app, decrypt, state } = createHarness();
    const body = Buffer.from(JSON.stringify({ event: "charge.success", data: { id: "CACHE_1" } }));
    const headers = paystackHeaders(body);

    expect((await postWebhook(app, "paystack", "test", PAYSTACK_PUBLIC_ID, body, headers)).status).toBe(200);
    expect((await postWebhook(app, "paystack", "test", PAYSTACK_PUBLIC_ID, body, headers)).status).toBe(200);
    expect(decrypt).toHaveBeenCalledTimes(1);
    expect(state.inserts).toHaveLength(1);
  });

  it("refreshes the cache when the credential row revision changes", async () => {
    const { app, state, decrypt } = createHarness();
    const body = Buffer.from(JSON.stringify({ event: "charge.success", data: { id: "CACHE_2" } }));
    const headers = paystackHeaders(body);

    expect((await postWebhook(app, "paystack", "test", PAYSTACK_PUBLIC_ID, body, headers)).status).toBe(200);
    decrypt.mockClear();
    state.connection.updatedAt = new Date("2026-02-01T00:00:00.000Z");

    expect((await postWebhook(app, "paystack", "test", PAYSTACK_PUBLIC_ID, body, headers)).status).toBe(200);
    expect(decrypt).toHaveBeenCalledTimes(1);
  });
});

describe("webhook structured logging", () => {
  function webhookLine(event: string): Record<string, unknown> {
    const line = capturedLogLines().find((entry) => entry.event === event);
    if (!line) throw new Error(`Missing log line ${event}`);
    return line;
  }

  function expectCommonFields(line: Record<string, unknown>): void {
    expect(line).toMatchObject({
      provider: "paystack",
      environment: "test",
      requestId: "req-log-test",
    });
    expect(typeof line.outcome).toBe("string");
  }

  it("logs accepted and duplicate outcomes with dedupe keys and no capability ID or payload", async () => {
    const raw = Buffer.from(
      JSON.stringify({
        event: "charge.success",
        data: { id: "LOG_1", note: "customer_payload_marker" },
      }),
    );
    const { app } = createHarness();
    const headers = { ...paystackHeaders(raw), "x-request-id": "req-log-test" };

    const first = await postWebhook(app, "paystack", "test", PAYSTACK_PUBLIC_ID, raw, headers);
    const second = await postWebhook(app, "paystack", "test", PAYSTACK_PUBLIC_ID, raw, headers);
    expect(first.status).toBe(200);
    expect(second.status).toBe(200);

    const accepted = webhookLine("webhook.accepted");
    expectCommonFields(accepted);
    expect(accepted.outcome).toBe("accepted");
    expect(accepted.connectionId).toBe(CONNECTION_ID);
    expect(accepted.dedupeKey).toBe("charge.success:LOG_1");

    const duplicate = capturedLogLines().filter((line) => line.event === "webhook.accepted").at(-1)!;
    expectCommonFields(duplicate);
    expect(duplicate.outcome).toBe("duplicate");
    expect(duplicate.dedupeKey).toBe("charge.success:LOG_1");
    expect(duplicate).not.toHaveProperty("eventId");
    expect(duplicate).not.toHaveProperty("eventPublicId");

    const output = JSON.stringify(capturedLogLines());
    expect(output).not.toContain(PAYSTACK_PUBLIC_ID);
    expect(output).not.toContain("customer_payload_marker");
    expect(output).not.toContain(PAYSTACK_SECRET);
    expect(output).not.toContain(PAYSTACK_WEBHOOK_SECRET);
  });

  it("logs rejected outcomes with a public-ID fingerprint instead of the capability token", async () => {
    const raw = Buffer.from(JSON.stringify({ event: "charge.success", data: { id: "LOG_2" } }));
    const { app } = createHarness();
    const response = await postWebhook(
      app,
      "paystack",
      "test",
      PAYSTACK_PUBLIC_ID,
      raw,
      { "x-request-id": "req-log-test", "paystack-signature": `t=${Math.floor(Date.now() / 1000)},v1=whk_test:${"0".repeat(128)}` },
    );
    expect(response.status).toBe(401);

    const rejected = webhookLine("webhook.rejected");
    expectCommonFields(rejected);
    expect(rejected.outcome).toBe("rejected");
    expect(rejected.connectionId).toBe(CONNECTION_ID);
    expect(rejected.publicIdFingerprint).toMatch(/^[0-9a-f]{12}$/);
    expect(JSON.stringify(capturedLogLines())).not.toContain(PAYSTACK_PUBLIC_ID);
  });

  it("logs normalization failures with common fields after committing the row", async () => {
    const raw = Buffer.from(
      JSON.stringify({ event: "charge.success", data: { id: "LOG_3", note: "normalizer_secret_marker" } }),
    );
    const { app, state } = createHarness({ normalizeThrows: true });
    const response = await postWebhook(
      app,
      "paystack",
      "test",
      PAYSTACK_PUBLIC_ID,
      raw,
      { ...paystackHeaders(raw), "x-request-id": "req-log-test" },
    );

    expect(response.status).toBe(200);
    expect(response.body.data.category).toBe("unclassified");
    expect(state.inserts).toHaveLength(1);
    const failed = webhookLine("webhook.normalization_failed");
    expectCommonFields(failed);
    expect(failed.outcome).toBe("normalization_failed");
    expect(failed.connectionId).toBe(CONNECTION_ID);
    expect(JSON.stringify(capturedLogLines())).not.toContain("normalizer_secret_marker");
  });
});

describe("amount normalization", () => {
  it("accepts only safe integers and leaves Paystack integer minor units unchanged", () => {
    expect(readAmount(5000)).toBe(5000);
    expect(readAmount(12.7)).toBeNull();
    expect(readAmount(Number.MAX_SAFE_INTEGER + 1)).toBeNull();

    const payload = { event: "charge.success", data: { id: "AMT_1", amount: 5000, currency: "NGN" } };
    const normalized = normalizePaystackEvent({
      payload,
      rawBody: Buffer.from(JSON.stringify(payload)),
      eventId: "EVT0001",
      businessId: BUSINESS_ID,
      connectionId: CONNECTION_ID,
      environment: "test",
      receivedAt: new Date("2026-01-01T00:00:00.000Z"),
      identity: { eventType: "charge.success", resourceId: "AMT_1", providerEventId: "AMT_1" },
    });
    expect(normalized.amount).toBe(5000);
  });

  it("defers Flutterwave amount normalization to M5", () => {
    const payload = { event: "charge.completed", data: { id: "AMT_2", amount: 5000 } };
    const normalized = normalizeFlutterwaveEvent({
      payload,
      rawBody: Buffer.from(JSON.stringify(payload)),
      eventId: "EVT0002",
      businessId: BUSINESS_ID,
      connectionId: CONNECTION_ID,
      environment: "test",
      receivedAt: new Date("2026-01-01T00:00:00.000Z"),
      identity: { eventType: "charge.completed", resourceId: "AMT_2", providerEventId: "AMT_2" },
    });
    expect(normalized.amount).toBeNull();
  });
});
