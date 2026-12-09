import { sql } from "drizzle-orm";
import { check, index, pgTable, text, timestamp, uniqueIndex, varchar } from "drizzle-orm/pg-core";
import { businesses, users } from "./identity";

/**
 * Standard reusable addresses. A row belongs to either a user or a business.
 * The owner XOR check enforces exactly one owner.
 */
export const addresses = pgTable(
  "addresses",
  {
    id: varchar("id", { length: 26 }).primaryKey(),
    userId: varchar("user_id", { length: 26 }).references(() => users.id, {
      onDelete: "cascade",
    }),
    businessId: varchar("business_id", { length: 26 }).references(() => businesses.id, {
      onDelete: "cascade",
    }),
    line1: text("line1").notNull(),
    line2: text("line2"),
    city: text("city").notNull(),
    state: text("state"),
    postalCode: text("postal_code"),
    country: varchar("country", { length: 2 }).notNull(),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [
    check(
      "addresses_owner_xor_chk",
      sql`((${table.userId} is null) <> (${table.businessId} is null))`,
    ),
    uniqueIndex("addresses_user_id_uq")
      .on(table.userId)
      .where(sql`${table.userId} is not null`),
    uniqueIndex("addresses_business_id_uq")
      .on(table.businessId)
      .where(sql`${table.businessId} is not null`),
    index("addresses_user_idx").on(table.userId),
    index("addresses_business_idx").on(table.businessId),
  ],
);
