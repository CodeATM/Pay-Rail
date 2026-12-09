import {
  customType,
  foreignKey,
  index,
  integer,
  jsonb,
  pgTable,
  text,
  timestamp,
  uniqueIndex,
  varchar,
} from "drizzle-orm/pg-core";
import { businesses } from "./identity";
import {
  connectionEnvironment,
  deliveryStatus,
  outboxStatus,
  providerName,
} from "./enums";
import { providerAccounts, webhookEndpoints } from "./provider-accounts";
import { providerConnections } from "./provider-connections";

const bytea = customType<{ data: Buffer; driverData: Buffer }>({
  dataType() {
    return "bytea";
  },
});

/** Canonical gateway transaction facts, scoped to one provider account. */
export const paymentTransactions = pgTable(
  "payment_transactions",
  {
    id: text("id").primaryKey(),
    publicId: varchar("public_id", { length: 7 }).notNull(),
    businessId: varchar("business_id", { length: 26 })
      .notNull()
      .references(() => businesses.id, { onDelete: "cascade" }),
    providerAccountId: text("provider_account_id")
      .notNull()
      .references(() => providerAccounts.id, { onDelete: "cascade" }),
    providerTransactionId: text("provider_transaction_id").notNull(),
    reference: text("reference"),
    /** Integer minor units (kobo, cents). Never floating point. */
    amount: integer("amount").notNull(),
    currency: text("currency").notNull(),
    status: text("status").notNull(),
    occurredAt: timestamp("occurred_at", { withTimezone: true }),
    metadata: jsonb("metadata").$type<Record<string, unknown>>(),
    createdAt: timestamp("created_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
  },
  (table) => [
    uniqueIndex("payment_transactions_public_id_uq").on(table.publicId),
    uniqueIndex("payment_transactions_identity_uq").on(
      table.providerAccountId,
      table.providerTransactionId,
    ),
    index("payment_transactions_business_date_idx").on(
      table.businessId,
      table.createdAt,
    ),
  ],
);

/** Immutable record of an accepted, signature-verified provider webhook. */
export const webhookEvents = pgTable(
  "webhook_events",
  {
    id: text("id").primaryKey(),
    publicId: varchar("public_id", { length: 7 }).notNull(),
    businessId: varchar("business_id", { length: 26 })
      .notNull()
      .references(() => businesses.id, { onDelete: "cascade" }),
    connectionId: text("connection_id").notNull(),
    provider: providerName("provider").notNull(),
    environment: connectionEnvironment("environment").notNull(),
    providerEventId: text("provider_event_id"),
    dedupeKey: text("dedupe_key").notNull(),
    eventType: text("event_type").notNull(),
    /** Exact raw bytes retained for audit and signature re-verification. */
    rawBody: bytea("raw_body").notNull(),
    payload: jsonb("payload").$type<Record<string, unknown>>().notNull(),
    occurredAt: timestamp("occurred_at", { withTimezone: true }),
    receivedAt: timestamp("received_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
  },
  (table) => [
    uniqueIndex("webhook_events_public_id_uq").on(table.publicId),
    uniqueIndex("webhook_events_dedupe_uq").on(table.connectionId, table.dedupeKey),
    index("webhook_events_business_received_idx").on(
      table.businessId,
      table.receivedAt,
    ),
    foreignKey({
      columns: [table.connectionId, table.provider, table.environment],
      foreignColumns: [
        providerConnections.id,
        providerConnections.provider,
        providerConnections.environment,
      ],
      name: "webhook_events_connection_identity_fk",
    }).onDelete("cascade"),
  ],
);

/** Append-only attempt history; replay inserts a new row, never updates one. */
export const deliveryAttempts = pgTable(
  "delivery_attempts",
  {
    id: text("id").primaryKey(),
    publicId: varchar("public_id", { length: 7 }).notNull(),
    businessId: varchar("business_id", { length: 26 })
      .notNull()
      .references(() => businesses.id, { onDelete: "cascade" }),
    eventId: text("event_id")
      .notNull()
      .references(() => webhookEvents.id, { onDelete: "cascade" }),
    endpointId: text("endpoint_id")
      .notNull()
      .references(() => webhookEndpoints.id, { onDelete: "cascade" }),
    attemptNumber: integer("attempt_number").notNull(),
    status: deliveryStatus("status").notNull(),
    responseStatus: integer("response_status"),
    payloadHash: text("payload_hash").notNull(),
    errorMessage: text("error_message"),
    nextAttemptAt: timestamp("next_attempt_at", { withTimezone: true }),
    startedAt: timestamp("started_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
    completedAt: timestamp("completed_at", { withTimezone: true }),
  },
  (table) => [
    uniqueIndex("delivery_attempts_public_id_uq").on(table.publicId),
    uniqueIndex("delivery_attempts_identity_uq").on(
      table.eventId,
      table.endpointId,
      table.attemptNumber,
    ),
    index("delivery_attempts_retry_idx").on(table.status, table.nextAttemptAt),
  ],
);

/** Transactional outbox: written in the same DB transaction as the event. */
export const outboxMessages = pgTable(
  "outbox_messages",
  {
    id: text("id").primaryKey(),
    businessId: varchar("business_id", { length: 26 })
      .notNull()
      .references(() => businesses.id, { onDelete: "cascade" }),
    eventId: text("event_id").references(() => webhookEvents.id, {
      onDelete: "set null",
    }),
    messageKey: text("message_key").notNull().unique(),
    queueName: text("queue_name").notNull(),
    payload: jsonb("payload").$type<Record<string, unknown>>().notNull(),
    status: outboxStatus("status").notNull().default("pending"),
    attempts: integer("attempts").notNull().default(0),
    availableAt: timestamp("available_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
    publishedAt: timestamp("published_at", { withTimezone: true }),
    lastError: text("last_error"),
    createdAt: timestamp("created_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
  },
  (table) => [index("outbox_messages_dispatch_idx").on(table.status, table.availableAt)],
);
