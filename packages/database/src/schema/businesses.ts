import {
  index,
  pgTable,
  text,
  timestamp,
  uniqueIndex,
  varchar,
} from "drizzle-orm/pg-core";
import { businesses, users } from "./identity";

/** PayRail-issued company API keys. Distinct from payment provider credentials. */
export const apiKeys = pgTable(
  "api_keys",
  {
    id: text("id").primaryKey(),
    publicId: varchar("public_id", { length: 7 }).notNull(),
    businessId: varchar("business_id", { length: 26 })
      .notNull()
      .references(() => businesses.id, { onDelete: "cascade" }),
    name: text("name").notNull(),
    /** Non-secret identification string, for example `prk_ABCDEFG`. */
    keyPrefix: text("key_prefix").notNull(),
    /** SHA-256 of the full high-entropy key. Plaintext is never persisted. */
    keyHash: text("key_hash").notNull().unique(),
    createdByUserId: varchar("created_by_user_id", { length: 26 }).references(
      () => users.id,
      { onDelete: "set null" },
    ),
    expiresAt: timestamp("expires_at", { withTimezone: true }),
    lastUsedAt: timestamp("last_used_at", { withTimezone: true }),
    revokedAt: timestamp("revoked_at", { withTimezone: true }),
    rotatedAt: timestamp("rotated_at", { withTimezone: true }),
    createdAt: timestamp("created_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
  },
  (table) => [
    uniqueIndex("api_keys_public_id_uq").on(table.publicId),
    index("api_keys_business_idx").on(table.businessId),
    index("api_keys_created_by_idx").on(table.createdByUserId),
    index("api_keys_expires_idx").on(table.expiresAt),
  ],
);

export { businesses } from "./identity";
