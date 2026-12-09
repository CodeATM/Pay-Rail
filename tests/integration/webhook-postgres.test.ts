import { createHmac } from "node:crypto";
import { eq, inArray, sql } from "drizzle-orm";
import type { Pool } from "pg";
import request from "supertest";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { envSchema } from "@payrail/config";
import {
  businesses,
  createDb,
  createPool,
  providerConnections,
  webhookEvents,
  type Db,
} from "@payrail/database";
import {
  createProviderRegistry,
  type ProviderName,
  type ProviderRegistry,
} from "@payrail/providers";
import type {
  EncryptedProviderCredentials,
  ProviderCredentialContext,
} from "@payrail/provider-credentials";
import type { ProviderCredentialDecryptor } from "@payrail/provider-credentials/decrypt";
import { createAppId, createPublicId } from "@payrail/shared";
import { createApp } from "../../apps/api/src/app";
import { createLambdaHandler, type LambdaEventLike } from "../../apps/api/src/lambda";
import { createWebhookCredentialCache } from "../../apps/api/src/modules/providers/webhook-credential-cache";
import type { WebhookIngressDependencies } from "../../apps/api/src/modules/providers/webhook-ingestion.service";

// Dummy values only: no real provider or KMS credential is read or written here.
const PAYSTACK_TEST_SECRET = "s4_whsec_test_dummy";
const PAYSTACK_LIVE_SECRET = "s4_whsec_live_dummy";
const FLUTTERWAVE_SECRET = "s4_flw_secret_dummy";

type Names = string[] | string;

function asNames(value: Names | null | undefined): string[] {
  if (Array.isArray(value)) return value.map(String);
  if (typeof value !== "string") return [];
  return value.replace(/^\{/, "").replace(/\}$/, "").split(",").filter(Boolean);
}

function sameColumns(actual: string[], expected: string[]): boolean {
  return actual.length === expected.length && actual.every((name, index) => name === expected[index]);
}

describe("S-4 real Postgres webhook ingestion", () => {
  let pool: Pool | undefined;
  let db: Db;
  let cleanupReady = false;
  let businessId = "";
  let paystackTestId = "";
  let paystackLiveId = "";
  let flutterwaveTestId = "";
  let paystackTestPublicId = "";
  let flutterwaveTestPublicId = "";
  let decryptCount = 0;

  async function columnsOf(table: string): Promise<Map<string, string>> {
    const result = await pool!.query<{ column_name: string; data_type: string }>(
      `select column_name, data_type
         from information_schema.columns
        where table_schema = 'public' and table_name = $1`,
      [table],
    );
    return new Map(result.rows.map((row) => [row.column_name, row.data_type]));
  }

  async function indexesOf(
    table: string,
  ): Promise<Array<{ name: string; unique: boolean; columns: string[] }>> {
    const result = await pool!.query<{
      name: string;
      is_unique: boolean;
      columns: Names;
    }>(
      `select i.relname as name, ix.indisunique as is_unique,
              array_agg(a.attname order by k.ord) as columns
         from pg_index ix
         join pg_class i on i.oid = ix.indexrelid
         join pg_class t on t.oid = ix.indrelid
         join pg_namespace n on n.oid = t.relnamespace
         cross join lateral unnest(ix.indkey) with ordinality as k(attnum, ord)
         join pg_attribute a on a.attrelid = t.oid and a.attnum = k.attnum
        where n.nspname = 'public' and t.relname = $1 and not ix.indisprimary
        group by i.oid, i.relname, ix.indisunique`,
      [table],
    );
    return result.rows.map((row) => ({
      name: row.name,
      unique: row.is_unique,
      columns: asNames(row.columns),
    }));
  }

  async function foreignKeysOf(table: string): Promise<
    Array<{
      name: string;
      source: string[];
      targetTable: string;
      target: string[];
      onDelete: string;
    }>
  > {
    const result = await pool!.query<{
      name: string;
      source: Names;
      target_table: string;
      target: Names;
      on_delete: string;
    }>(
      `select c.conname as name,
              (select array_agg(a.attname order by u.ord)
                 from unnest(c.conkey) with ordinality as u(attnum, ord)
                 join pg_attribute a on a.attrelid = c.conrelid and a.attnum = u.attnum) as source,
              (select relname from pg_class where oid = c.confrelid) as target_table,
              (select array_agg(a.attname order by u.ord)
                 from unnest(c.confkey) with ordinality as u(attnum, ord)
                 join pg_attribute a on a.attrelid = c.confrelid and a.attnum = u.attnum) as target,
              c.confdeltype as on_delete
         from pg_constraint c
         join pg_class t on t.oid = c.conrelid
         join pg_namespace n on n.oid = t.relnamespace
        where c.contype = 'f' and n.nspname = 'public' and t.relname = $1`,
      [table],
    );
    return result.rows.map((row) => ({
      name: row.name,
      source: asNames(row.source),
      targetTable: row.target_table,
      target: asNames(row.target),
      onDelete: row.on_delete,
    }));
  }

  /** STEP 0. Read-only: runs before any fixture insert and before any delete. */
  async function assertExpectedSchema(): Promise<void> {
    const failures: string[] = [];
    const eventColumns = await columnsOf("webhook_events");
    for (const column of ["connection_id", "environment", "provider", "raw_body", "dedupe_key"]) {
      if (!eventColumns.has(column)) failures.push(`webhook_events.${column} is missing`);
    }
    if (eventColumns.get("raw_body") && eventColumns.get("raw_body") !== "bytea") {
      failures.push(
        `webhook_events.raw_body must be bytea, found ${eventColumns.get("raw_body")}`,
      );
    }

    const eventIndexes = await indexesOf("webhook_events");
    if (
      !eventIndexes.some(
        (index) => index.unique && sameColumns(index.columns, ["connection_id", "dedupe_key"]),
      )
    ) {
      failures.push("webhook_events lacks a unique index on (connection_id, dedupe_key)");
    }

    const connectionIndexes = await indexesOf("provider_connections");
    if (
      !connectionIndexes.some(
        (index) => index.unique && sameColumns(index.columns, ["id", "provider", "environment"]),
      )
    ) {
      failures.push("provider_connections lacks a unique index on (id, provider, environment)");
    }

    const foreignKeys = await foreignKeysOf("webhook_events");
    if (
      !foreignKeys.some(
        (key) =>
          sameColumns(key.source, ["connection_id", "provider", "environment"]) &&
          key.targetTable === "provider_connections" &&
          sameColumns(key.target, ["id", "provider", "environment"]) &&
          key.onDelete === "c",
      )
    ) {
      failures.push(
        "webhook_events lacks composite FK (connection_id, provider, environment) -> " +
          "provider_connections (id, provider, environment) ON DELETE CASCADE",
      );
    }

    if (failures.length > 0) {
      throw new Error(
        `S-4 STEP 0 schema precheck failed; no rows were deleted:\n- ${failures.join("\n- ")}\n` +
          "Reconcile the migration and schema under AGENTS.md; no rows were deleted.",
      );
    }
  }

  beforeAll(async () => {
    const url = process.env.DATABASE_URL?.trim();
    if (!url) {
      throw new Error("DATABASE_URL is required; global setup must load the test env");
    }

    // Keep the suite's own name check in addition to the provider choke point.
    let nameFromUrl: string;
    try {
      nameFromUrl = decodeURIComponent(new URL(url).pathname.replace(/^\//, ""));
    } catch {
      throw new Error("DATABASE_URL could not be parsed");
    }
    if (!nameFromUrl.endsWith("_test")) {
      throw new Error("S-4 aborted: DATABASE_URL database name must end in _test");
    }

    pool = createPool(url);
    const probe = await pool.query<{ name: string }>("select current_database() as name");
    if (!probe.rows[0]?.name?.endsWith("_test")) {
      throw new Error("S-4 aborted: connected database name must end in _test");
    }

    db = createDb(pool);
    await assertExpectedSchema();

    businessId = createAppId();
    paystackTestId = createAppId();
    paystackLiveId = createAppId();
    flutterwaveTestId = createAppId();
    paystackTestPublicId = createPublicId();
    flutterwaveTestPublicId = createPublicId();

    await db.insert(businesses).values({
      id: businessId,
      publicId: createPublicId(),
      name: `S-4 ${businessId}`,
      slug: `s4-${businessId}`,
      email: `${businessId}@example.test`,
      environment: "sandbox",
      status: "active",
    });
    await db.insert(providerConnections).values([
      {
        id: paystackTestId,
        publicId: paystackTestPublicId,
        businessId,
        provider: "paystack",
        environment: "test",
        displayName: "S-4 Paystack test",
        secretCiphertext: "s4-envelope",
        encryptedDataKey: "s4-wrapped-key",
        kmsKeyArn: "alias/s4-dummy",
        status: "active",
      },
      {
        id: paystackLiveId,
        publicId: createPublicId(),
        businessId,
        provider: "paystack",
        environment: "live",
        displayName: "S-4 Paystack live",
        secretCiphertext: "s4-envelope",
        encryptedDataKey: "s4-wrapped-key",
        kmsKeyArn: "alias/s4-dummy",
        status: "active",
      },
      {
        id: flutterwaveTestId,
        publicId: flutterwaveTestPublicId,
        businessId,
        provider: "flutterwave",
        environment: "test",
        displayName: "S-4 Flutterwave test",
        secretCiphertext: "s4-envelope",
        encryptedDataKey: "s4-wrapped-key",
        kmsKeyArn: "alias/s4-dummy",
        status: "active",
      },
    ]);
    cleanupReady = true;
  });

  afterAll(async () => {
    if (cleanupReady) {
      const ids = [paystackTestId, paystackLiveId, flutterwaveTestId];
      await db.delete(webhookEvents).where(inArray(webhookEvents.connectionId, ids));
      await db.delete(providerConnections).where(inArray(providerConnections.id, ids));
      await db.delete(businesses).where(eq(businesses.id, businessId));
    }
    await pool?.end();
  });

  const credentialsByConnection = new Map<
    string,
    { secretKey: string; webhookSecret?: string }
  >();

  const decryptor: ProviderCredentialDecryptor = {
    async decrypt(
      _envelope: EncryptedProviderCredentials,
      context: ProviderCredentialContext,
    ) {
      decryptCount += 1;
      const credentials = credentialsByConnection.get(context.connectionId);
      if (!credentials) throw new Error("S-4 unexpected connection id");
      return credentials;
    },
  };

  function seedCredentials(): void {
    credentialsByConnection.set(paystackTestId, {
      secretKey: "sk_test_s4_dummy",
      webhookSecret: PAYSTACK_TEST_SECRET,
    });
    credentialsByConnection.set(paystackLiveId, {
      secretKey: "sk_live_s4_dummy",
      webhookSecret: PAYSTACK_LIVE_SECRET,
    });
    credentialsByConnection.set(flutterwaveTestId, {
      secretKey: "FLWSECK_TEST-S4-DUMMY",
      webhookSecret: FLUTTERWAVE_SECRET,
    });
    decryptCount = 0;
  }

  function makeApp(options: {
    decryptor?: ProviderCredentialDecryptor;
    registry?: ProviderRegistry;
    database?: Db;
  } = {}) {
    const deps: WebhookIngressDependencies = {
      db: options.database ?? db,
      decryptor: options.decryptor ?? decryptor,
      credentialCache: createWebhookCredentialCache(),
    };
    if (options.registry) deps.registry = options.registry;
    return createApp({
      env: envSchema.parse({ NODE_ENV: "test", API_BASE_URL: "https://api.payrail.test" }),
      webhookIngress: deps,
    });
  }

  function postWebhook(
    app: ReturnType<typeof createApp>,
    provider: "paystack" | "flutterwave",
    environment: "test" | "live",
    publicId: string,
    raw: Buffer,
    headers: Record<string, string> = {},
  ) {
    return request(app)
      .post(`/webhooks/${provider}/${environment}/${publicId}`)
      .set("content-type", "application/json")
      .set("x-request-id", "s4-integration")
      .set(headers)
      .send(raw.toString("utf8"));
  }

  function paystackHeaders(raw: Buffer, secret = PAYSTACK_TEST_SECRET): Record<string, string> {
    const timestamp = Math.floor(Date.now() / 1000);
    const signature = createHmac("sha512", secret)
      .update(`${timestamp}.`)
      .update(raw)
      .digest("hex");
    return { "paystack-signature": `t=${timestamp},v1=whk_s4:${signature}` };
  }

  function flutterwaveHeaders(raw: Buffer): Record<string, string> {
    return {
      "flutterwave-signature": createHmac("sha256", FLUTTERWAVE_SECRET)
        .update(raw)
        .digest("base64"),
    };
  }

  async function countFor(connectionId: string): Promise<number> {
    const rows = await db
      .select({ count: sql<number>`count(*)::int` })
      .from(webhookEvents)
      .where(eq(webhookEvents.connectionId, connectionId));
    return rows[0]?.count ?? 0;
  }

  beforeAll(() => {
    seedCredentials();
  });

  it("stores one row for two sequential identical deliveries", async () => {
    const app = makeApp();
    const id = `S4-SEQ-${createAppId()}`;
    const raw = Buffer.from(
      JSON.stringify({ event: "charge.success", data: { id, reference: "S4-REF-SEQ" } }),
    );
    const headers = paystackHeaders(raw);

    const first = await postWebhook(app, "paystack", "test", paystackTestPublicId, raw, headers);
    const second = await postWebhook(app, "paystack", "test", paystackTestPublicId, raw, headers);

    expect(first.status).toBe(200);
    expect(first.body.data.duplicate).toBe(false);
    expect(second.status).toBe(200);
    expect(second.body.data.duplicate).toBe(true);
    expect(await countFor(paystackTestId)).toBe(1);
  });

  it("stores one row for ten concurrent identical deliveries with exactly one non-duplicate", async () => {
    const app = makeApp();
    const id = `S4-CONC-${createAppId()}`;
    const raw = Buffer.from(JSON.stringify({ event: "charge.success", data: { id } }));
    const headers = paystackHeaders(raw);

    const responses = await Promise.all(
      Array.from({ length: 10 }, () =>
        postWebhook(app, "paystack", "test", paystackTestPublicId, raw, headers),
      ),
    );

    expect(responses.every((response) => response.status === 200)).toBe(true);
    expect(responses.filter((response) => response.body.data.duplicate === false)).toHaveLength(1);
    expect(responses.filter((response) => response.body.data.duplicate === true)).toHaveLength(9);
    expect(await countFor(paystackTestId)).toBe(2);
  });

  it("commits the row and returns 200 when normalization throws", async () => {
    const base = createProviderRegistry();
    const normalizeThrows: ProviderRegistry = {
      ...base,
      getAdapter: (name: ProviderName) => {
        const adapter = base.getAdapter(name);
        if (name !== "paystack" || !adapter) return adapter;
        return {
          ...adapter,
          normalizeEvent: () => {
            throw new Error("s4-normalization-failure");
          },
        };
      },
    };
    const app = makeApp({ registry: normalizeThrows });
    const before = await countFor(paystackTestId);
    const id = `S4-NORM-${createAppId()}`;
    const raw = Buffer.from(JSON.stringify({ event: "charge.success", data: { id } }));

    const response = await postWebhook(app, "paystack", "test", paystackTestPublicId, raw, paystackHeaders(raw));

    expect(response.status).toBe(200);
    expect(response.body.data.received).toBe(true);
    expect(await countFor(paystackTestId)).toBe(before + 1);
  });

  it("rejects a tampered body with 401 and stores no row", async () => {
    const app = makeApp();
    const before = await countFor(paystackTestId);
    const raw = Buffer.from(
      JSON.stringify({ event: "charge.success", data: { id: `S4-TAMPER-${createAppId()}` } }),
    );
    const headers = paystackHeaders(raw);
    const tampered = Buffer.from(raw.toString("utf8").replace("charge.success", "charge.failed"));

    const response = await postWebhook(app, "paystack", "test", paystackTestPublicId, tampered, headers);

    expect(response.status).toBe(401);
    expect(await countFor(paystackTestId)).toBe(before);
  });

  it("rejects a missing signature header with 401 and stores no row", async () => {
    const app = makeApp();
    const before = await countFor(paystackTestId);
    const raw = Buffer.from(
      JSON.stringify({ event: "charge.success", data: { id: `S4-NOSIG-${createAppId()}` } }),
    );

    const response = await postWebhook(app, "paystack", "test", paystackTestPublicId, raw);

    expect(response.status).toBe(401);
    expect(await countFor(paystackTestId)).toBe(before);
  });

  it("rejects a signature made with the live-environment secret on the test route", async () => {
    const app = makeApp();
    const before = await countFor(paystackTestId);
    const raw = Buffer.from(
      JSON.stringify({ event: "charge.success", data: { id: `S4-WRONGENV-${createAppId()}` } }),
    );

    const response = await postWebhook(
      app,
      "paystack",
      "test",
      paystackTestPublicId,
      raw,
      paystackHeaders(raw, PAYSTACK_LIVE_SECRET),
    );

    expect(response.status).toBe(401);
    expect(await countFor(paystackTestId)).toBe(before);
  });

  it("rejects unknown and malformed public ids before decryption or any write", async () => {
    const app = makeApp();
    const beforeCount = await countFor(paystackTestId);
    const beforeDecrypts = decryptCount;
    const raw = Buffer.from(
      JSON.stringify({ event: "charge.success", data: { id: `S4-IDS-${createAppId()}` } }),
    );
    const headers = paystackHeaders(raw);
    const publicIds = ["ZZZZZZZ", "ABC", "TOOLONG1", "AB!CD12", "zzzzzzz"];

    for (const publicId of publicIds) {
      const response = await postWebhook(app, "paystack", "test", publicId, raw, headers);
      expect(response.status).toBe(401);
    }

    expect(decryptCount).toBe(beforeDecrypts);
    expect(await countFor(paystackTestId)).toBe(beforeCount);
  });

  it("rejects an oversized body with 413 and stores no row", async () => {
    const app = makeApp();
    const before = await countFor(paystackTestId);
    const oversized = `"${"a".repeat(1024 * 1024 + 64)}"`;

    const response = await postWebhook(
      app,
      "paystack",
      "test",
      paystackTestPublicId,
      Buffer.from(oversized),
      paystackHeaders(Buffer.from(oversized)),
    );

    expect(response.status).toBe(413);
    expect(await countFor(paystackTestId)).toBe(before);
  });

  it("stores exact bytes from a base64 Lambda body containing multi-byte UTF-8 and whitespace", async () => {
    const app = makeApp();
    const handler = createLambdaHandler(app);
    const id = `S4-Λ-请求-${createAppId()}`;
    const raw = Buffer.from(
      `{\n\t"event" : "charge.success",\n  "data" : { "id" : "${id}", "reference" : "  REF  Λ  " }\n}`,
      "utf8",
    );
    const event: LambdaEventLike = {
      version: "1.0",
      httpMethod: "POST",
      path: `/webhooks/paystack/test/${paystackTestPublicId}`,
      headers: {
        "content-type": "application/json",
        ...paystackHeaders(raw),
      },
      body: raw.toString("base64"),
      isBase64Encoded: true,
      requestContext: {
        requestId: "s4-base64-utf8",
        identity: { sourceIp: "127.0.0.1" },
      },
    };

    const response = await handler(event, {});

    expect(response.statusCode).toBe(200);
    const rows = await db
      .select({ rawBody: webhookEvents.rawBody })
      .from(webhookEvents)
      .where(eq(webhookEvents.dedupeKey, `charge.success:${id}`));
    expect(rows).toHaveLength(1);
    expect(Buffer.from(rows[0].rawBody).equals(raw)).toBe(true);
  });

  it("rejects a direct insert whose provider/environment does not match the connection", async () => {
    const before = await countFor(paystackTestId);
    const id = createAppId();

    await expect(
      db.insert(webhookEvents).values({
        id,
        publicId: createPublicId(),
        businessId,
        connectionId: paystackTestId,
        provider: "flutterwave",
        environment: "live",
        dedupeKey: `s4-mismatch-${id}`,
        eventType: "s4.mismatch",
        rawBody: Buffer.from("{}"),
        payload: {},
        receivedAt: new Date(),
      }),
    ).rejects.toThrow();

    expect(await countFor(paystackTestId)).toBe(before);
  });

  it("returns 5xx with no row when the decryptor fails", async () => {
    const failingDecryptor: ProviderCredentialDecryptor = {
      async decrypt() {
        throw new Error("s4-kms-unavailable");
      },
    };
    const app = makeApp({ decryptor: failingDecryptor });
    const before = await countFor(paystackTestId);
    const raw = Buffer.from(
      JSON.stringify({ event: "charge.success", data: { id: `S4-KMS-${createAppId()}` } }),
    );

    const response = await postWebhook(app, "paystack", "test", paystackTestPublicId, raw, paystackHeaders(raw));

    expect(response.status).toBeGreaterThanOrEqual(500);
    expect(await countFor(paystackTestId)).toBe(before);
  });

  it("returns 5xx with no row when the credential DB read fails", async () => {
    const delegate = db as unknown as {
      insert: (...args: unknown[]) => unknown;
      transaction: (...args: unknown[]) => unknown;
    };
    const failingDb = {
      select: () => {
        throw new Error("s4-db-unavailable");
      },
      insert: (...args: unknown[]) => delegate.insert(...args),
      transaction: (...args: unknown[]) => delegate.transaction(...args),
    } as unknown as Db;
    const app = makeApp({ database: failingDb });
    const before = await countFor(paystackTestId);
    const raw = Buffer.from(
      JSON.stringify({ event: "charge.success", data: { id: `S4-DB-${createAppId()}` } }),
    );

    const response = await postWebhook(app, "paystack", "test", paystackTestPublicId, raw, paystackHeaders(raw));

    expect(response.status).toBeGreaterThanOrEqual(500);
    expect(await countFor(paystackTestId)).toBe(before);
  });

  it("accepts a Flutterwave-signed payload through the same real database path", async () => {
    const app = makeApp();
    const before = await countFor(flutterwaveTestId);
    const raw = Buffer.from(
      JSON.stringify({
        event: "charge.completed",
        data: { id: `S4-FLW-${createAppId()}`, status: "successful", currency: "NGN" },
      }),
    );

    const response = await postWebhook(
      app,
      "flutterwave",
      "test",
      flutterwaveTestPublicId,
      raw,
      flutterwaveHeaders(raw),
    );

    expect(response.status).toBe(200);
    expect(response.body.data.duplicate).toBe(false);
    expect(await countFor(flutterwaveTestId)).toBe(before + 1);
  });
});
