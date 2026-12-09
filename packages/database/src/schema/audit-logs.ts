import { index, jsonb, pgTable, text, timestamp, varchar } from "drizzle-orm/pg-core";
import { businesses } from "./identity";

export const auditLogs = pgTable(
  "audit_logs",
  {
    id: text("id").primaryKey(),
    businessId: varchar("business_id", { length: 26 }).references(() => businesses.id, {
      onDelete: "cascade",
    }),
    actorType: text("actor_type").notNull(),
    actorId: text("actor_id"),
    action: text("action").notNull(),
    resourceType: text("resource_type").notNull(),
    resourceId: text("resource_id"),
    metadata: jsonb("metadata").$type<Record<string, unknown>>(),
    createdAt: timestamp("created_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
  },
  (table) => [index("audit_logs_business_created_idx").on(table.businessId, table.createdAt)],
);
