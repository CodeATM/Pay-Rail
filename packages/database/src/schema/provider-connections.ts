import {
  index,
  pgTable,
  text,
  timestamp,
  uniqueIndex,
  varchar,
} from "drizzle-orm/pg-core";
import { businesses } from "./identity";
import { accountStatus, connectionEnvironment, providerName } from "./enums";

/**
 * One encrypted credential set per business, provider and environment.
 * The ciphertext is an AES-GCM envelope; the data key is wrapped by the
 * stage KMS key. No plaintext credential is persisted.
 */
export const providerConnections = pgTable(
  "provider_connections",
  {
    id: varchar("id", { length: 26 }).primaryKey(),
    publicId: varchar("public_id", { length: 7 }).notNull(),
    businessId: varchar("business_id", { length: 26 })
      .notNull()
      .references(() => businesses.id, { onDelete: "cascade" }),
    provider: providerName("provider").notNull(),
    environment: connectionEnvironment("environment").notNull(),
    displayName: text("display_name").notNull(),
    externalAccountId: text("external_account_id"),
    secretCiphertext: text("secret_ciphertext").notNull(),
    encryptedDataKey: text("encrypted_data_key").notNull(),
    kmsKeyArn: text("kms_key_arn").notNull(),
    status: accountStatus("status").notNull().default("active"),
    lastValidatedAt: timestamp("last_validated_at", { withTimezone: true }),
    createdAt: timestamp("created_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
  },
  (table) => [
    uniqueIndex("provider_connections_public_id_uq").on(table.publicId),
    index("provider_connections_business_idx").on(table.businessId),
    uniqueIndex("provider_connections_business_provider_environment_uq").on(
      table.businessId,
      table.provider,
      table.environment,
    ),
    uniqueIndex("provider_connections_id_provider_environment_uq").on(
      table.id,
      table.provider,
      table.environment,
    ),
  ],
);
