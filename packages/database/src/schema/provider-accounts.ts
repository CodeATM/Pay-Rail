import {
  index,
  pgTable,
  text,
  timestamp,
  uniqueIndex,
  varchar,
} from "drizzle-orm/pg-core";
import { businesses } from "./identity";
import { accountStatus, providerName } from "./enums";

/**
 * Gateway credentials are stored as envelope-encrypted ciphertext. The
 * data key itself is encrypted by AWS KMS; no plaintext secret is persisted.
 */
export const providerAccounts = pgTable(
  "provider_accounts",
  {
    id: text("id").primaryKey(),
    publicId: varchar("public_id", { length: 7 }).notNull(),
    businessId: varchar("business_id", { length: 26 })
      .notNull()
      .references(() => businesses.id, { onDelete: "cascade" }),
    provider: providerName("provider").notNull(),
    displayName: text("display_name").notNull(),
    externalAccountId: text("external_account_id"),
    secretKeyCiphertext: text("secret_key_ciphertext").notNull(),
    webhookSecretCiphertext: text("webhook_secret_ciphertext"),
    encryptedDataKey: text("encrypted_data_key").notNull(),
    kmsKeyArn: text("kms_key_arn").notNull(),
    webhookSigningMode: text("webhook_signing_mode"),
    status: accountStatus("status").notNull().default("active"),
    createdAt: timestamp("created_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
  },
  (table) => [
    uniqueIndex("provider_accounts_public_id_uq").on(table.publicId),
    index("provider_accounts_business_idx").on(table.businessId),
    uniqueIndex("provider_accounts_identity_uq").on(
      table.businessId,
      table.provider,
      table.externalAccountId,
    ),
  ],
);

export const webhookEndpoints = pgTable(
  "webhook_endpoints",
  {
    id: text("id").primaryKey(),
    publicId: varchar("public_id", { length: 7 }).notNull(),
    businessId: varchar("business_id", { length: 26 })
      .notNull()
      .references(() => businesses.id, { onDelete: "cascade" }),
    url: text("url").notNull(),
    description: text("description"),
    signingSecretCiphertext: text("signing_secret_ciphertext").notNull(),
    encryptedDataKey: text("encrypted_data_key").notNull(),
    kmsKeyArn: text("kms_key_arn").notNull(),
    status: accountStatus("status").notNull().default("active"),
    createdAt: timestamp("created_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
  },
  (table) => [
    uniqueIndex("webhook_endpoints_public_id_uq").on(table.publicId),
    uniqueIndex("webhook_endpoints_business_url_uq").on(table.businessId, table.url),
  ],
);
