import { randomBytes } from "node:crypto";
import type { Db } from "@payrail/database";
import {
  PUBLIC_ID_INSERT_ATTEMPTS,
  isPublicIdConflict,
  providerConnections,
} from "@payrail/database";
import {
  AppError,
  BadRequestError,
  ConflictError,
  NotFoundError,
  ValidationError,
  createAppId,
  createPublicId,
  isPublicId,
  normalizePublicId,
  nowUtc,
} from "@payrail/shared";
import {
  ProviderValidationError,
  type ProviderCredentialValidation,
  type ProviderCredentialValues,
  type ProviderEnvironment,
  type ProviderName,
  type ProviderRegistry,
} from "@payrail/providers";
import type { ProviderCredentialEncryptor } from "@payrail/provider-credentials/encrypt";
import type { ProviderCredentialDecryptor } from "@payrail/provider-credentials/decrypt";
import { and, eq } from "drizzle-orm";
import { insertAuditLog } from "../audit/audit.service";
import { assertActiveMembership } from "../tenancy/tenant.service";

const IDENTITY_CONSTRAINT = "provider_connections_business_provider_environment_uq";
const AUDIT_RESOURCE_TYPE = "provider_connection";

export interface ProviderConnectionDependencies {
  db: Db;
  registry: ProviderRegistry;
  encryptor: ProviderCredentialEncryptor;
  decryptor: ProviderCredentialDecryptor;
}

export interface CreateProviderConnectionInput {
  provider: ProviderName;
  environment: ProviderEnvironment;
  displayName: string;
  credentials: ProviderCredentialValues;
}

export interface RotateProviderConnectionInput {
  credentials: ProviderCredentialValues;
}

/** A write response may expose a freshly generated secret exactly once. */
export type ProviderConnectionWriteResult = PublicConnection & {
  generatedWebhookSecret?: string;
};

function generateWebhookSecret(): string {
  return `whsec_${randomBytes(32).toString("base64url")}`;
}

/** Outcome classes are explicit so callers never treat an outage as a bad key. */
export type ProviderValidationOutcome =
  | "valid"
  | "invalid_credentials"
  | "provider_unavailable"
  | "provider_timeout"
  | "credential_decryption_failed";

export interface ProviderConnectionValidationResult {
  outcome: ProviderValidationOutcome;
  valid: boolean;
  reason?: string;
  checkedAt: Date;
  externalAccountId?: string;
}

export interface ProviderConnectionValidationResponse {
  connection: PublicConnection;
  validation: ProviderConnectionValidationResult;
}

type AdapterOutcome =
  | { kind: "valid"; result: ProviderCredentialValidation }
  | { kind: "invalid_credentials"; reason: string }
  | { kind: "provider_unavailable"; reason: string }
  | { kind: "provider_timeout"; reason: string };

const publicFields = {
  publicId: providerConnections.publicId,
  provider: providerConnections.provider,
  environment: providerConnections.environment,
  displayName: providerConnections.displayName,
  externalAccountId: providerConnections.externalAccountId,
  status: providerConnections.status,
  lastValidatedAt: providerConnections.lastValidatedAt,
  createdAt: providerConnections.createdAt,
  updatedAt: providerConnections.updatedAt,
};

type PublicConnection = {
  publicId: string;
  provider: ProviderName;
  environment: ProviderEnvironment;
  displayName: string;
  externalAccountId: string | null;
  status: "active" | "paused" | "disconnected";
  lastValidatedAt: Date | null;
  createdAt: Date;
  updatedAt: Date;
};

type InternalConnection = PublicConnection & { id: string };

type ValidationConnection = {
  id: string;
  publicId: string;
  provider: ProviderName;
  environment: ProviderEnvironment;
  secretCiphertext: string;
  encryptedDataKey: string;
  kmsKeyArn: string;
};

/**
 * Internal-only routing record for webhook ingress. Never serialize it to an
 * API response; the internal id is for KMS context and dedupe scoping.
 */
export interface WebhookRoutingConnection {
  id: string;
  publicId: string;
  businessId: string;
  provider: ProviderName;
  environment: ProviderEnvironment;
  status: PublicConnection["status"];
}

function normalizeConnectionPublicId(publicId: string): string {
  const normalized = normalizePublicId(publicId);
  if (!isPublicId(normalized)) throw new NotFoundError("Connection not found");
  return normalized;
}

function isIdentityConflict(error: unknown): boolean {
  return isPublicIdConflict(error, IDENTITY_CONSTRAINT);
}

async function getConnectionByPublicId(
  db: Db,
  businessId: string,
  publicId: string,
  includeInternalId = false,
): Promise<PublicConnection | InternalConnection> {
  const rows = await db
    .select(
      includeInternalId ? { id: providerConnections.id, ...publicFields } : publicFields,
    )
    .from(providerConnections)
    .where(
      and(
        eq(providerConnections.businessId, businessId),
        eq(providerConnections.publicId, normalizeConnectionPublicId(publicId)),
      ),
    )
    .limit(1);

  const row = rows[0];
  if (!row) throw new NotFoundError("Connection not found");
  return row as InternalConnection;
}

async function getValidationConnection(
  db: Db,
  businessId: string,
  publicId: string,
): Promise<ValidationConnection> {
  const rows = await db
    .select({
      id: providerConnections.id,
      publicId: providerConnections.publicId,
      provider: providerConnections.provider,
      environment: providerConnections.environment,
      secretCiphertext: providerConnections.secretCiphertext,
      encryptedDataKey: providerConnections.encryptedDataKey,
      kmsKeyArn: providerConnections.kmsKeyArn,
    })
    .from(providerConnections)
    .where(
      and(
        eq(providerConnections.businessId, businessId),
        eq(providerConnections.publicId, normalizeConnectionPublicId(publicId)),
      ),
    )
    .limit(1);
  const row = rows[0];
  if (!row) throw new NotFoundError("Connection not found");
  return row;
}

/**
 * Resolve a webhook routing identifier without trusting caller-supplied
 * business, provider or environment values. This record is never serialized
 * through the management API.
 */
export async function getWebhookRoutingConnection(
  deps: Pick<ProviderConnectionDependencies, "db">,
  connectionPublicId: string,
): Promise<WebhookRoutingConnection> {
  const rows = await deps.db
    .select({
      id: providerConnections.id,
      publicId: providerConnections.publicId,
      businessId: providerConnections.businessId,
      provider: providerConnections.provider,
      environment: providerConnections.environment,
      status: providerConnections.status,
    })
    .from(providerConnections)
    .where(eq(providerConnections.publicId, normalizeConnectionPublicId(connectionPublicId)))
    .limit(1);

  const row = rows[0];
  if (!row || row.status !== "active") throw new NotFoundError("Connection not found");
  return row as WebhookRoutingConnection;
}

export interface WebhookCredentialConnection {
  id: string;
  secretCiphertext: string;
  encryptedDataKey: string;
  kmsKeyArn: string;
  /** Cache revision: rotation replaces this value. */
  updatedAt: Date;
}

/**
 * Separate from the routing record so the routing shape stays free of secrets.
 * The caller supplies the trusted internal connection id and business scope.
 */
export async function getWebhookCredentialConnection(
  deps: Pick<ProviderConnectionDependencies, "db">,
  connection: Pick<WebhookRoutingConnection, "id" | "businessId">,
): Promise<WebhookCredentialConnection> {
  const rows = await deps.db
    .select({
      id: providerConnections.id,
      secretCiphertext: providerConnections.secretCiphertext,
      encryptedDataKey: providerConnections.encryptedDataKey,
      kmsKeyArn: providerConnections.kmsKeyArn,
      updatedAt: providerConnections.updatedAt,
    })
    .from(providerConnections)
    .where(
      and(
        eq(providerConnections.id, connection.id),
        eq(providerConnections.businessId, connection.businessId),
      ),
    )
    .limit(1);

  const row = rows[0];
  if (!row) throw new NotFoundError("Connection not found");
  return row;
}

function credentialValues(credentials: ProviderCredentialValues): ProviderCredentialValues {
  const values: ProviderCredentialValues = { secretKey: credentials.secretKey.trim() };
  if (credentials.webhookSecret?.trim()) {
    values.webhookSecret = credentials.webhookSecret.trim();
  }
  return values;
}

async function decryptStoredCredentials(
  deps: ProviderConnectionDependencies,
  businessId: string,
  connection: Pick<
    ValidationConnection,
    "id" | "provider" | "secretCiphertext" | "encryptedDataKey" | "kmsKeyArn"
  >,
): Promise<ProviderCredentialValues> {
  const decrypted = await deps.decryptor.decrypt(
    {
      version: 1,
      ciphertext: connection.secretCiphertext,
      encryptedDataKey: connection.encryptedDataKey,
      keyId: connection.kmsKeyArn,
    },
    {
      businessId,
      connectionId: connection.id,
      provider: connection.provider,
    },
  );

  const values: ProviderCredentialValues = { secretKey: decrypted.secretKey ?? "" };
  if (decrypted.webhookSecret?.trim()) {
    values.webhookSecret = decrypted.webhookSecret.trim();
  }
  return values;
}

/**
 * The single adapter call site for create, rotate, and explicit validation.
 * It classifies provider answers without turning an outage into a bad key.
 */
async function validateWithAdapter(
  deps: ProviderConnectionDependencies,
  provider: ProviderName,
  environment: ProviderEnvironment,
  credentials: ProviderCredentialValues,
): Promise<AdapterOutcome> {
  const definition = deps.registry.get(provider);
  if (!definition) throw new BadRequestError("Unknown provider");

  const adapter = deps.registry.getAdapter(provider);
  if (!adapter || definition.status !== "available") {
    throw new BadRequestError(`${definition.label} connections are not enabled`);
  }

  try {
    const result = await adapter.validateCredentials({
      provider,
      environment,
      credentials: credentialValues(credentials),
    });
    if (!result.valid) {
      return { kind: "invalid_credentials", reason: result.reason ?? "Validation failed" };
    }
    return { kind: "valid", result };
  } catch (error) {
    if (error instanceof ProviderValidationError) {
      return { kind: error.failure, reason: error.message };
    }
    if (error instanceof BadRequestError) throw error;
    return { kind: "provider_unavailable", reason: "Validation failed" };
  }
}

function acceptedCredentials(outcome: AdapterOutcome): ProviderCredentialValidation {
  switch (outcome.kind) {
    case "valid":
      return outcome.result;
    case "invalid_credentials":
      throw new ValidationError("Provider credential validation failed", {
        reason: outcome.reason,
      });
    case "provider_timeout":
      throw new AppError(
        503,
        "provider_timeout",
        "Provider credential validation timed out",
        { reason: outcome.reason },
      );
    case "provider_unavailable":
      throw new AppError(
        503,
        "provider_unavailable",
        "Provider credential validation is unavailable",
        { reason: outcome.reason },
      );
  }
}

async function validateAdapterCredentials(
  deps: ProviderConnectionDependencies,
  provider: ProviderName,
  environment: ProviderEnvironment,
  credentials: ProviderCredentialValues,
): Promise<{ externalAccountId?: string }> {
  const outcome = await validateWithAdapter(deps, provider, environment, credentials);
  const result = acceptedCredentials(outcome);
  return result.externalAccountId ? { externalAccountId: result.externalAccountId } : {};
}

export async function listProviderConnections(
  deps: ProviderConnectionDependencies,
  userId: string,
  businessId: string,
): Promise<PublicConnection[]> {
  await assertActiveMembership(deps.db, userId, businessId);
  return deps.db
    .select(publicFields)
    .from(providerConnections)
    .where(eq(providerConnections.businessId, businessId));
}

export async function getProviderConnection(
  deps: ProviderConnectionDependencies,
  businessId: string,
  connectionPublicId: string,
): Promise<PublicConnection> {
  return getConnectionByPublicId(deps.db, businessId, connectionPublicId) as Promise<PublicConnection>;
}

export async function createProviderConnection(
  deps: ProviderConnectionDependencies,
  input: CreateProviderConnectionInput,
  userId: string,
  businessId: string,
): Promise<ProviderConnectionWriteResult> {
  await assertActiveMembership(deps.db, userId, businessId);

  const values = credentialValues(input.credentials);
  // Only Flutterwave secrets are generated. Paystack's signing secret is
  // user-supplied and may be absent; the legacy header path covers that case.
  const generatedWebhookSecret =
    input.provider === "flutterwave" && !values.webhookSecret
      ? generateWebhookSecret()
      : undefined;
  if (generatedWebhookSecret) values.webhookSecret = generatedWebhookSecret;

  const validation = await validateAdapterCredentials(
    deps,
    input.provider,
    input.environment,
    values,
  );
  const id = createAppId();
  const now = nowUtc();
  const encrypted = await deps.encryptor.encrypt(values, {
    businessId,
    connectionId: id,
    provider: input.provider,
  });

  // Each public-ID collision gets a new transaction; statements issued after a
  // unique violation belong to an aborted PostgreSQL transaction.
  for (let attempt = 0; attempt < PUBLIC_ID_INSERT_ATTEMPTS; attempt += 1) {
    const publicId = createPublicId();
    try {
      await deps.db.transaction(async (tx) => {
        await tx.insert(providerConnections).values({
          id,
          publicId,
          businessId,
          provider: input.provider,
          environment: input.environment,
          displayName: input.displayName.trim(),
          externalAccountId: validation.externalAccountId ?? null,
          secretCiphertext: encrypted.ciphertext,
          encryptedDataKey: encrypted.encryptedDataKey,
          kmsKeyArn: encrypted.keyId,
          status: "active",
          lastValidatedAt: now,
          createdAt: now,
          updatedAt: now,
        });

        await insertAuditLog(tx, {
          businessId,
          actorId: userId,
          action: "provider_connection.created",
          resourceType: AUDIT_RESOURCE_TYPE,
          resourceId: id,
          metadata: {
            provider: input.provider,
            environment: input.environment,
          },
        });
      });
      break;
    } catch (error) {
      if (isIdentityConflict(error)) {
        throw new ConflictError("A connection already exists for this provider and environment");
      }
      if (!isPublicIdConflict(error, "provider_connections_public_id_uq")) throw error;
      if (attempt === PUBLIC_ID_INSERT_ATTEMPTS - 1) throw error;
    }
  }

  const row = await deps.db
    .select({ publicId: providerConnections.publicId })
    .from(providerConnections)
    .where(eq(providerConnections.id, id))
    .limit(1);
  const connection = (await getConnectionByPublicId(
    deps.db,
    businessId,
    row[0]!.publicId,
  )) as PublicConnection;
  return generatedWebhookSecret ? { ...connection, generatedWebhookSecret } : connection;
}

export async function rotateProviderConnection(
  deps: ProviderConnectionDependencies,
  connectionPublicId: string,
  input: RotateProviderConnectionInput,
  userId: string,
  businessId: string,
): Promise<ProviderConnectionWriteResult> {
  await assertActiveMembership(deps.db, userId, businessId);
  const current = (await getConnectionByPublicId(
    deps.db,
    businessId,
    connectionPublicId,
    true,
  )) as InternalConnection;

  const requestedCredentials = credentialValues(input.credentials);
  let credentials = requestedCredentials;
  let generatedWebhookSecret: string | undefined;
  if (current.provider === "flutterwave" && !requestedCredentials.webhookSecret) {
    const stored = await getValidationConnection(deps.db, businessId, connectionPublicId);
    try {
      const existing = await decryptStoredCredentials(deps, businessId, stored);
      if (existing.webhookSecret) {
        // Preserve the M3 contract: rotating the API key does not silently
        // invalidate a webhook secret the customer already configured.
        credentials = { ...requestedCredentials, webhookSecret: existing.webhookSecret };
      } else {
        // Legacy Flutterwave connections without a signing secret receive one.
        generatedWebhookSecret = generateWebhookSecret();
        credentials = { ...requestedCredentials, webhookSecret: generatedWebhookSecret };
      }
    } catch {
      throw new AppError(
        503,
        "credential_decryption_failed",
        "Stored credentials could not be decrypted",
      );
    }
  }

  const validation = await validateAdapterCredentials(
    deps,
    current.provider,
    current.environment,
    credentials,
  );
  const now = nowUtc();
  const encrypted = await deps.encryptor.encrypt(credentials, {
    businessId,
    connectionId: current.id,
    provider: current.provider,
  });

  await deps.db.transaction(async (tx) => {
    await tx
      .update(providerConnections)
      .set({
        secretCiphertext: encrypted.ciphertext,
        encryptedDataKey: encrypted.encryptedDataKey,
        kmsKeyArn: encrypted.keyId,
        externalAccountId: validation.externalAccountId ?? null,
        status: "active",
        lastValidatedAt: now,
        updatedAt: now,
      })
      .where(eq(providerConnections.id, current.id));

    await insertAuditLog(tx, {
      businessId,
      actorId: userId,
      action: "provider_connection.rotated",
      resourceType: AUDIT_RESOURCE_TYPE,
      resourceId: current.publicId,
      metadata: { provider: current.provider, environment: current.environment },
    });
  });

  const connection = (await getConnectionByPublicId(
    deps.db,
    businessId,
    current.publicId,
  )) as PublicConnection;
  return generatedWebhookSecret ? { ...connection, generatedWebhookSecret } : connection;
}

export async function validateProviderConnection(
  deps: ProviderConnectionDependencies,
  connectionPublicId: string,
  userId: string,
  businessId: string,
): Promise<ProviderConnectionValidationResponse> {
  await assertActiveMembership(deps.db, userId, businessId);
  const connection = await getValidationConnection(deps.db, businessId, connectionPublicId);
  const checkedAt = nowUtc();

  let decrypted: ProviderCredentialValues;
  try {
    decrypted = await decryptStoredCredentials(deps, businessId, connection);
  } catch {
    await insertAuditLog(deps.db, {
      businessId,
      actorId: userId,
      action: "provider_connection.validated",
      resourceType: AUDIT_RESOURCE_TYPE,
      resourceId: connection.publicId,
      metadata: { provider: connection.provider, environment: connection.environment, outcome: "credential_decryption_failed" },
    });
    return {
      connection: await getConnectionByPublicId(deps.db, businessId, connection.publicId),
      validation: {
        outcome: "credential_decryption_failed",
        valid: false,
        reason: "Stored credentials could not be decrypted",
        checkedAt,
      },
    };
  }

  const credentials: ProviderCredentialValues = decrypted;
  const outcome = await validateWithAdapter(
    deps,
    connection.provider,
    connection.environment,
    credentials,
  );

  const result: ProviderConnectionValidationResult = {
    outcome: outcome.kind,
    valid: outcome.kind === "valid",
    checkedAt,
    ...(outcome.kind === "valid" && outcome.result.externalAccountId
      ? { externalAccountId: outcome.result.externalAccountId }
      : {}),
    ...(outcome.kind !== "valid" ? { reason: outcome.reason } : {}),
  };

  // Only a definitive provider answer changes credential state. Outages,
  // timeouts, and KMS failures must not mark a working credential as bad.
  if (outcome.kind === "valid" || outcome.kind === "invalid_credentials") {
    const nextStatus: PublicConnection["status"] =
      outcome.kind === "valid" ? "active" : "disconnected";
    await deps.db.transaction(async (tx) => {
      await tx
        .update(providerConnections)
        .set({
          status: nextStatus,
          lastValidatedAt: checkedAt,
          updatedAt: checkedAt,
          ...(result.externalAccountId ? { externalAccountId: result.externalAccountId } : {}),
        })
        .where(eq(providerConnections.id, connection.id));

      await insertAuditLog(tx, {
        businessId,
        actorId: userId,
        action: "provider_connection.validated",
        resourceType: AUDIT_RESOURCE_TYPE,
        resourceId: connection.publicId,
        metadata: {
          provider: connection.provider,
          environment: connection.environment,
          outcome: result.outcome,
        },
      });
    });
  } else {
    await insertAuditLog(deps.db, {
      businessId,
      actorId: userId,
      action: "provider_connection.validated",
      resourceType: AUDIT_RESOURCE_TYPE,
      resourceId: connection.publicId,
      metadata: {
        provider: connection.provider,
        environment: connection.environment,
        outcome: result.outcome,
      },
    });
  }

  return {
    connection: await getConnectionByPublicId(deps.db, businessId, connection.publicId),
    validation: result,
  };
}

export async function deleteProviderConnection(
  deps: ProviderConnectionDependencies,
  connectionPublicId: string,
  userId: string,
  businessId: string,
): Promise<PublicConnection> {
  await assertActiveMembership(deps.db, userId, businessId);
  const connection = (await getConnectionByPublicId(
    deps.db,
    businessId,
    connectionPublicId,
    true,
  )) as InternalConnection;

  await deps.db.transaction(async (tx) => {
    await tx
      .delete(providerConnections)
      .where(eq(providerConnections.id, connection.id));

    await insertAuditLog(tx, {
      businessId,
      actorId: userId,
      action: "provider_connection.deleted",
      resourceType: AUDIT_RESOURCE_TYPE,
      resourceId: connection.publicId,
      metadata: { provider: connection.provider, environment: connection.environment },
    });
  });

  return connection;
}
