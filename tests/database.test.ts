import { getTableConfig } from "drizzle-orm/pg-core";
import { describe, expect, it, vi } from "vitest";
import {
  businessInvitations,
  providerConnections,
  webhookEvents,
} from "../packages/database/src/schema";
import { createPoolConfig } from "../packages/database/src/client";
import {
  insertWithPublicIdRetry,
  isPublicIdConflict,
} from "../packages/database/src/public-ids";

function publicIdConflict(constraint = "users_public_id_uq"): Error {
  return Object.assign(new Error("duplicate key"), {
    code: "23505",
    constraint,
  });
}

const remote = (sslmode = "?sslmode=require") =>
  `postgresql://user:secret@db.example.com/payrail${sslmode}`;

describe("database TLS configuration", () => {
  it("forces verified TLS for remote hosts and removes weak URL overrides", () => {
    const config = createPoolConfig(remote());

    expect(config.ssl).toEqual({ rejectUnauthorized: true });
    const url = new URL(config.connectionString as string);
    expect(url.searchParams.has("sslmode")).toBe(false);
    expect(url.searchParams.has("sslrootcert")).toBe(false);
  });

  it("rejects unverified or missing remote TLS modes", () => {
    expect(() => createPoolConfig(remote("?sslmode=prefer"))).toThrow(
      /verified PostgreSQL TLS mode/,
    );
    expect(() => createPoolConfig(remote("?sslmode=disable"))).toThrow(
      /verified PostgreSQL TLS mode/,
    );
    // Even when the URL omits sslmode, the client forces verified TLS.
    expect(createPoolConfig(remote("")).ssl).toEqual({ rejectUnauthorized: true });
  });

  it("keeps local development connections non-TLS", () => {
    const config = createPoolConfig("postgresql://payrail:payrail@localhost:5432/payrail");

    expect(config.ssl).toBeUndefined();
  });
});

describe("public ID collision retries", () => {
  it("retries only the targeted unique constraint", () => {
    expect(isPublicIdConflict(publicIdConflict(), "users_public_id_uq")).toBe(true);
    expect(isPublicIdConflict(publicIdConflict("users_email_uq"), "users_public_id_uq")).toBe(
      false,
    );
    expect(isPublicIdConflict(new Error("other"), "users_public_id_uq")).toBe(false);
  });

  it("retries a colliding insert and returns the successful row", async () => {
    const candidates = ["AAAAAAA", "BBBBBBB"];
    const generatePublicId = vi.fn(() => candidates.shift() ?? "CCCCCCC");
    const insert = vi
      .fn()
      .mockRejectedValueOnce(publicIdConflict())
      .mockResolvedValueOnce({ id: "usr_01", publicId: "BBBBBBB" });

    const row = await insertWithPublicIdRetry("users_public_id_uq", insert, {
      generatePublicId,
    });

    expect(row.publicId).toBe("BBBBBBB");
    expect(generatePublicId).toHaveBeenCalledTimes(2);
    expect(insert).toHaveBeenNthCalledWith(1, "AAAAAAA");
    expect(insert).toHaveBeenNthCalledWith(2, "BBBBBBB");
  });

  it("fails after the configured attempts", async () => {
    const insert = vi.fn().mockRejectedValue(publicIdConflict());

    await expect(
      insertWithPublicIdRetry("users_public_id_uq", insert, { attempts: 3 }),
    ).rejects.toThrow("duplicate key");
    expect(insert).toHaveBeenCalledTimes(3);
  });
});

function sqlSource(value: unknown): string {
  if (Array.isArray(value)) return value.map(sqlSource).join("");
  if (value == null) return "";
  if (typeof value === "string") return value;
  if (typeof value === "object") {
    const candidate = value as {
      name?: string;
      queryChunks?: unknown[];
      value?: unknown;
    };
    if (typeof candidate.name === "string") return candidate.name;
    if (Array.isArray(candidate.queryChunks)) {
      return candidate.queryChunks.map(sqlSource).join("");
    }
    if ("value" in candidate) return sqlSource(candidate.value);
  }
  return String(value);
}

describe("partial index predicates", () => {
  it("keeps pending-invitation uniqueness immutable", () => {
    const predicates = getTableConfig(businessInvitations)
      .indexes.map((index) => index.config.where)
      .filter((where): where is NonNullable<typeof where> => Boolean(where))
      .map(sqlSource);

    expect(predicates.some((predicate) => predicate.includes("now()"))).toBe(false);
    expect(
      predicates.some(
        (predicate) =>
          predicate.includes("accepted_at is null") &&
          predicate.includes("revoked_at is null"),
      ),
    ).toBe(true);
  });
});

describe("M4 readiness schema", () => {
  it("keeps provider connection identity scoped to business, provider and environment", () => {
    const indexes = getTableConfig(providerConnections).indexes;
    const identity = indexes.find(
      (index) =>
        index.config.name === "provider_connections_business_provider_environment_uq",
    );

    expect(identity?.config.columns.map((column) => column.name)).toEqual([
      "business_id",
      "provider",
      "environment",
    ]);
    expect(
      indexes.some((index) => index.config.name === "provider_connections_business_provider_uq"),
    ).toBe(false);
  });

  it("aligns webhook events with provider connections and byte-exact raw bodies", () => {
    const config = getTableConfig(webhookEvents);
    const columnNames = config.columns.map((column) => column.name);

    expect(columnNames).toContain("connection_id");
    expect(columnNames).toContain("environment");
    expect(columnNames).toContain("dedupe_key");
    expect(columnNames).not.toContain("provider_account_id");
    expect(columnNames).not.toContain("verification_status");
    expect(columnNames).not.toContain("signature_validated_at");

    const rawBody = config.columns.find((column) => column.name === "raw_body");
    expect(rawBody?.getSQLType()).toBe("bytea");

    const connectionForeignKey = config.foreignKeys.find((foreignKey) =>
      foreignKey.reference().columns.some((column) => column.name === "connection_id"),
    );
    expect(getTableConfig(connectionForeignKey!.reference().foreignTable).name).toBe(
      "provider_connections",
    );

    const dedupe = config.indexes.find(
      (index) => index.config.name === "webhook_events_dedupe_uq",
    );
    expect(dedupe?.config.columns.map((column) => column.name)).toEqual([
      "connection_id",
      "dedupe_key",
    ]);
  });
});
