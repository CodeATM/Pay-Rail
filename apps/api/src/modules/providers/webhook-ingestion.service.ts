import type { Db } from "@payrail/database";
import { isPublicIdConflict, webhookEvents } from "@payrail/database";
import {
  AppError,
  BadRequestError,
  NotFoundError,
  UnauthorizedError,
  createAppId,
  createPublicId,
  nowUtc,
} from "@payrail/shared";
import {
  dedupeKeyFor,
  providerRegistry,
  type ProviderEnvironment,
  type ProviderName,
  type ProviderRegistry,
  type ProviderWebhookAdapter,
  type WebhookEventCategory,
} from "@payrail/providers";
import type { ProviderCredentialDecryptor } from "@payrail/provider-credentials/decrypt";
import {
  getProviderCredentialDecryptor,
} from "./provider-credential-decryptor";
import {
  getWebhookCredentialConnection,
  getWebhookRoutingConnection,
} from "./provider-connection.service";
import {
  defaultWebhookCredentialCache,
  type WebhookCredentialCache,
} from "./webhook-credential-cache";
import { logWebhook } from "./webhook-log";

export const WEBHOOK_BODY_LIMIT = "1mb";
export const WEBHOOK_PUBLIC_ID_CONSTRAINT = "webhook_events_public_id_uq";

export type WebhookProvider = Extract<ProviderName, "paystack" | "flutterwave">;

export interface WebhookIngressDependencies {
  db: Db;
  decryptor?: ProviderCredentialDecryptor;
  registry?: ProviderRegistry;
  /** Private, bounded KMS-result cache. Defaults to the in-process singleton. */
  credentialCache?: WebhookCredentialCache;
  /** Injected in tests to make public-ID collision retries deterministic. */
  generatePublicId?: () => string;
  createEventId?: () => string;
}

export interface IngestProviderWebhookInput {
  provider: WebhookProvider;
  /** Raw URL segment; never trusted until it matches the stored connection. */
  environment: string;
  publicId: string;
  /** Exact request bytes. Must be set by the raw-body middleware. */
  rawBody: Buffer | undefined;
  /** Lower-cased header names with single string values only. */
  headers: Readonly<Record<string, string | undefined>>;
  /** Correlation ID from request context; never derived from the payload. */
  requestId: string;
}

export interface IngestProviderWebhookResult {
  /** Present only for a newly persisted event. */
  eventId?: string;
  /** Present only for a newly persisted event. */
  eventPublicId?: string;
  eventType: string;
  category: WebhookEventCategory;
  duplicate: boolean;
}

type RoutingConnection = Awaited<ReturnType<typeof getWebhookRoutingConnection>>;

function errorClassName(error: unknown): string {
  if (error instanceof Error) return error.name || error.constructor.name;
  if (typeof error === "object" && error !== null) {
    const name = (error as { name?: unknown }).name;
    if (typeof name === "string" && name.length > 0) return name;
  }
  return "UnknownError";
}

function logEnvironment(value: string): string {
  return value === "test" || value === "live" ? value : "invalid";
}

function infrastructureFailure(
  input: IngestProviderWebhookInput,
  error: unknown,
  connectionId?: string,
): never {
  logWebhook("error", "webhook.infrastructure_error", {
    outcome: "infrastructure_error",
    provider: input.provider,
    environment: logEnvironment(input.environment),
    requestId: input.requestId,
    connectionId,
    // Unresolved routing failures expose only a one-way fingerprint.
    publicId: connectionId ? undefined : input.publicId,
    errorClass: errorClassName(error),
  });
  throw new AppError(500, "internal_error", "Internal server error");
}

function rejectWebhook(
  input: IngestProviderWebhookInput,
  reason: string,
  options: { connectionId?: string } = {},
): UnauthorizedError {
  logWebhook("warn", "webhook.rejected", {
    outcome: "rejected",
    provider: input.provider,
    environment: logEnvironment(input.environment),
    requestId: input.requestId,
    connectionId: options.connectionId,
    // A one-way fingerprint makes correlation possible without exposing the
    // webhook URL's capability token.
    publicId: input.publicId,
    reason,
  });
  return new UnauthorizedError("Invalid webhook");
}

function parseEnvironment(input: IngestProviderWebhookInput): ProviderEnvironment {
  if (input.environment !== "test" && input.environment !== "live") {
    throw rejectWebhook(input, "invalid_environment");
  }
  return input.environment;
}

function requireWebhookAdapter(
  registry: ProviderRegistry,
  provider: WebhookProvider,
): ProviderWebhookAdapter {
  const adapter = registry.getAdapter(provider);
  if (
    !adapter?.verifyWebhookSignature ||
    !adapter.extractWebhookIdentity ||
    !adapter.normalizeEvent
  ) {
    throw new Error(`Webhook adapter unavailable for ${provider}`);
  }
  return adapter as ProviderWebhookAdapter;
}

async function resolveCredentials(
  input: IngestProviderWebhookInput,
  db: Db,
  decryptor: ProviderCredentialDecryptor,
  connection: RoutingConnection,
  cache: WebhookCredentialCache,
): Promise<{ secretKey: string; webhookSecret?: string }> {
  let envelope;
  try {
    envelope = await getWebhookCredentialConnection({ db }, connection);
  } catch (error) {
    if (error instanceof NotFoundError) {
      throw rejectWebhook(input, "credentials_unavailable", { connectionId: connection.id });
    }
    return infrastructureFailure(input, error, connection.id);
  }

  // The row is read on every request; rotation changes updatedAt and therefore
  // the cache key. Failures are never stored.
  const revision = envelope.updatedAt instanceof Date
    ? envelope.updatedAt.toISOString()
    : String(envelope.updatedAt ?? "unknown");
  const cacheKey = `${connection.id}:${revision}`;
  const cached = cache.get(cacheKey);
  if (cached) return cached;

  let decrypted;
  try {
    decrypted = await decryptor.decrypt(
      {
        version: 1,
        ciphertext: envelope.secretCiphertext,
        encryptedDataKey: envelope.encryptedDataKey,
        keyId: envelope.kmsKeyArn,
      },
      {
        businessId: connection.businessId,
        connectionId: connection.id,
        provider: connection.provider,
      },
    );
  } catch (error) {
    return infrastructureFailure(input, error, connection.id);
  }

  const credentials = {
    secretKey: decrypted.secretKey ?? "",
    webhookSecret: decrypted.webhookSecret?.trim() || undefined,
  };
  cache.set(cacheKey, credentials);
  return credentials;
}

function parseVerifiedJson(
  input: IngestProviderWebhookInput,
  rawBody: Buffer,
  connection: RoutingConnection,
): Record<string, unknown> {
  let parsed: unknown;
  try {
    parsed = JSON.parse(rawBody.toString("utf8"));
  } catch {
    logWebhook("warn", "webhook.rejected", {
      outcome: "rejected",
      provider: input.provider,
      environment: logEnvironment(input.environment),
      requestId: input.requestId,
      connectionId: connection.id,
      reason: "malformed_json",
    });
    throw new BadRequestError("Malformed webhook JSON body");
  }
  if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new BadRequestError("Webhook JSON body must be an object");
  }
  return parsed as Record<string, unknown>;
}

/**
 * Authenticated, durable webhook acceptance. No provider network call, outbound
 * delivery, or normalization work happens before the event row is committed.
 */
export async function ingestProviderWebhook(
  deps: WebhookIngressDependencies,
  input: IngestProviderWebhookInput,
): Promise<IngestProviderWebhookResult> {
  const environment = parseEnvironment(input);
  let adapter: ProviderWebhookAdapter;
  try {
    adapter = requireWebhookAdapter(deps.registry ?? providerRegistry, input.provider);
  } catch (error) {
    return infrastructureFailure(input, error);
  }

  let connection: RoutingConnection;
  try {
    connection = await getWebhookRoutingConnection({ db: deps.db }, input.publicId);
  } catch (error) {
    if (error instanceof NotFoundError) {
      throw rejectWebhook(input, "connection_not_found");
    }
    return infrastructureFailure(input, error);
  }

  if (connection.provider !== input.provider || connection.environment !== environment) {
    throw rejectWebhook(input, "connection_routing_mismatch", { connectionId: connection.id });
  }
  if (!input.rawBody || input.rawBody.length === 0) {
    throw rejectWebhook(input, "missing_raw_body", { connectionId: connection.id });
  }

  const rawBody = Buffer.from(input.rawBody);
  const credentials = await resolveCredentials(
    input,
    deps.db,
    deps.decryptor ?? getProviderCredentialDecryptor(),
    connection,
    deps.credentialCache ?? defaultWebhookCredentialCache,
  );
  const verification = adapter.verifyWebhookSignature(
    { rawBody, headers: input.headers },
    credentials,
  );
  if (!verification.valid) {
    throw rejectWebhook(input, verification.reason, { connectionId: connection.id });
  }

  const payload = parseVerifiedJson(input, rawBody, connection);
  const identity = adapter.extractWebhookIdentity({ payload, rawBody });
  const dedupeKey = dedupeKeyFor(identity, rawBody);
  const receivedAt = nowUtc();
  const eventId = (deps.createEventId ?? createAppId)();
  let eventPublicId = "";
  let duplicate = false;
  let inserted = false;

  for (let attempt = 0; attempt < 8; attempt += 1) {
    eventPublicId = (deps.generatePublicId ?? createPublicId)();
    try {
      const rows = await deps.db.transaction((tx) =>
        tx
          .insert(webhookEvents)
          .values({
            id: eventId,
            publicId: eventPublicId,
            businessId: connection.businessId,
            connectionId: connection.id,
            provider: connection.provider,
            environment: connection.environment,
            providerEventId: identity.providerEventId,
            dedupeKey,
            eventType: identity.eventType,
            rawBody,
            payload,
            occurredAt: null,
            receivedAt,
          })
          .onConflictDoNothing({ target: [webhookEvents.connectionId, webhookEvents.dedupeKey] })
          .returning({ id: webhookEvents.id }),
      );
      duplicate = rows.length === 0;
      inserted = !duplicate;
      break;
    } catch (error) {
      if (
        isPublicIdConflict(error, WEBHOOK_PUBLIC_ID_CONSTRAINT) &&
        attempt < 7
      ) {
        continue;
      }
      return infrastructureFailure(input, error, connection.id);
    }
  }
  if (!inserted && !duplicate) return infrastructureFailure(input, new Error("insert_failed"), connection.id);

  let category: WebhookEventCategory = "unclassified";
  try {
    const normalized = adapter.normalizeEvent({
      payload,
      rawBody,
      eventId,
      businessId: connection.businessId,
      connectionId: connection.id,
      environment: connection.environment,
      receivedAt,
      identity,
    });
    category = normalized.category;
    logWebhook("info", "webhook.accepted", {
      outcome: duplicate ? "duplicate" : "accepted",
      provider: connection.provider,
      environment: connection.environment,
      requestId: input.requestId,
      connectionId: connection.id,
      dedupeKey,
      ...(duplicate
        ? {}
        : { eventId, eventPublicId }),
      eventType: identity.eventType,
      category: normalized.category,
    });
  } catch {
    // Normalization is diagnostic only; the verified event is already durable.
    logWebhook("warn", "webhook.normalization_failed", {
      outcome: "normalization_failed",
      provider: connection.provider,
      environment: connection.environment,
      requestId: input.requestId,
      connectionId: connection.id,
      dedupeKey,
      eventType: identity.eventType,
    });
  }

  return {
    ...(duplicate ? {} : { eventId, eventPublicId }),
    eventType: identity.eventType,
    category,
    duplicate,
  };
}
