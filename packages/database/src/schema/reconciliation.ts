import {
  index,
  jsonb,
  pgTable,
  text,
  timestamp,
  uniqueIndex,
  varchar,
} from "drizzle-orm/pg-core";
import { businesses } from "./identity";
import { issueStatus, reconciliationStatus } from "./enums";
import { providerAccounts } from "./provider-accounts";
import { webhookEvents } from "./webhook-events";

export const reconciliationRuns = pgTable(
  "reconciliation_runs",
  {
    id: text("id").primaryKey(),
    publicId: varchar("public_id", { length: 7 }).notNull(),
    businessId: varchar("business_id", { length: 26 })
      .notNull()
      .references(() => businesses.id, { onDelete: "cascade" }),
    providerAccountId: text("provider_account_id").references(
      () => providerAccounts.id,
      { onDelete: "cascade" },
    ),
    status: reconciliationStatus("status").notNull().default("pending"),
    windowFrom: timestamp("window_from", { withTimezone: true }).notNull(),
    windowTo: timestamp("window_to", { withTimezone: true }).notNull(),
    cursor: text("cursor"),
    startedAt: timestamp("started_at", { withTimezone: true }),
    completedAt: timestamp("completed_at", { withTimezone: true }),
    lastError: text("last_error"),
    createdAt: timestamp("created_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
  },
  (table) => [
    uniqueIndex("reconciliation_runs_public_id_uq").on(table.publicId),
    index("reconciliation_runs_business_idx").on(table.businessId, table.createdAt),
  ],
);

export const reconciliationIssues = pgTable(
  "reconciliation_issues",
  {
    id: text("id").primaryKey(),
    publicId: varchar("public_id", { length: 7 }).notNull(),
    businessId: varchar("business_id", { length: 26 })
      .notNull()
      .references(() => businesses.id, { onDelete: "cascade" }),
    runId: text("run_id")
      .notNull()
      .references(() => reconciliationRuns.id, { onDelete: "cascade" }),
    providerAccountId: text("provider_account_id")
      .notNull()
      .references(() => providerAccounts.id, { onDelete: "cascade" }),
    eventId: text("event_id").references(() => webhookEvents.id, {
      onDelete: "set null",
    }),
    issueType: text("issue_type").notNull(),
    severity: text("severity").notNull(),
    providerTransactionId: text("provider_transaction_id"),
    reference: text("reference"),
    status: issueStatus("status").notNull().default("open"),
    details: jsonb("details").$type<Record<string, unknown>>(),
    detectedAt: timestamp("detected_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
    resolvedAt: timestamp("resolved_at", { withTimezone: true }),
  },
  (table) => [
    uniqueIndex("reconciliation_issues_public_id_uq").on(table.publicId),
    uniqueIndex("reconciliation_issues_identity_uq").on(
      table.runId,
      table.issueType,
      table.providerTransactionId,
    ),
    index("reconciliation_issues_business_status_idx").on(
      table.businessId,
      table.status,
    ),
  ],
);
