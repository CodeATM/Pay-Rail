import {
  boolean,
  index,
  pgTable,
  text,
  timestamp,
  uniqueIndex,
  varchar,
} from "drizzle-orm/pg-core";
import { sql } from "drizzle-orm";
import {
  businessEnvironment,
  businessStatus,
  membershipStatus,
  userRole,
} from "./enums";

export const businesses = pgTable(
  "businesses",
  {
    id: varchar("id", { length: 26 }).primaryKey(),
    publicId: varchar("public_id", { length: 7 }).notNull(),
    name: text("name").notNull(),
    slug: text("slug").notNull(),
    email: text("email").notNull(),
    environment: businessEnvironment("environment").notNull().default("sandbox"),
    status: businessStatus("status").notNull().default("pending"),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [
    uniqueIndex("businesses_public_id_uq").on(table.publicId),
    uniqueIndex("businesses_slug_uq").on(table.slug),
    index("businesses_environment_idx").on(table.environment),
  ],
);

export const users = pgTable(
  "users",
  {
    id: varchar("id", { length: 26 }).primaryKey(),
    publicId: varchar("public_id", { length: 7 }).notNull(),
    email: text("email").notNull(),
    passwordHash: text("password_hash").notNull(),
    emailVerifiedAt: timestamp("email_verified_at", { withTimezone: true }),
    isActive: boolean("is_active").notNull().default(true),
    /** Platform-wide reviewer privilege. Independent of business membership roles. */
    isPlatformAdmin: boolean("is_platform_admin").notNull().default(false),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [
    uniqueIndex("users_public_id_uq").on(table.publicId),
    uniqueIndex("users_email_uq").on(table.email),
  ],
);

export const profiles = pgTable(
  "profiles",
  {
    id: varchar("id", { length: 26 }).primaryKey(),
    userId: varchar("user_id", { length: 26 })
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    firstName: text("first_name").notNull(),
    lastName: text("last_name").notNull(),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [uniqueIndex("profiles_user_id_uq").on(table.userId)],
);

export const memberships = pgTable(
  "memberships",
  {
    id: varchar("id", { length: 26 }).primaryKey(),
    businessId: varchar("business_id", { length: 26 })
      .notNull()
      .references(() => businesses.id, { onDelete: "cascade" }),
    userId: varchar("user_id", { length: 26 })
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    role: userRole("role").notNull().default("member"),
    status: membershipStatus("status").notNull().default("active"),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [
    uniqueIndex("memberships_business_user_uq").on(table.businessId, table.userId),
    uniqueIndex("memberships_business_owner_uq")
      .on(table.businessId)
      .where(sql`${table.role} = 'owner'`),
    index("memberships_user_idx").on(table.userId),
    index("memberships_business_idx").on(table.businessId),
    index("memberships_business_role_idx").on(table.businessId, table.role),
  ],
);

/**
 * Email invitations for business membership. Only the SHA-256 token hash is
 * persisted; the raw token is sent once in the invitation email.
 */
export const businessInvitations = pgTable(
  "business_invitations",
  {
    id: varchar("id", { length: 26 }).primaryKey(),
    businessId: varchar("business_id", { length: 26 })
      .notNull()
      .references(() => businesses.id, { onDelete: "cascade" }),
    email: text("email").notNull(),
    role: userRole("role").notNull(),
    tokenHash: text("token_hash").notNull(),
    invitedByUserId: varchar("invited_by_user_id", { length: 26 })
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    expiresAt: timestamp("expires_at", { withTimezone: true }).notNull(),
    acceptedAt: timestamp("accepted_at", { withTimezone: true }),
    revokedAt: timestamp("revoked_at", { withTimezone: true }),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [
    uniqueIndex("business_invitations_token_hash_uq").on(table.tokenHash),
    // Partial-index predicates must be IMMUTABLE. Expiry is time-dependent, so
    // inviteMember revokes stale rows before insert and acceptance rechecks it.
    uniqueIndex("business_invitations_pending_uq")
      .on(table.businessId, table.email)
      .where(sql`${table.acceptedAt} is null and ${table.revokedAt} is null`),
    index("business_invitations_business_idx").on(table.businessId),
    index("business_invitations_email_idx").on(table.email),
    index("business_invitations_inviter_idx").on(table.invitedByUserId),
  ],
);

export const sessions = pgTable(
  "sessions",
  {
    id: varchar("id", { length: 26 }).primaryKey(),
    userId: varchar("user_id", { length: 26 })
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    businessId: varchar("business_id", { length: 26 }).references(() => businesses.id, {
      onDelete: "set null",
    }),
    tokenHash: text("token_hash").notNull(),
    csrfTokenHash: text("csrf_token_hash").notNull(),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    lastSeenAt: timestamp("last_seen_at", { withTimezone: true }).notNull().defaultNow(),
    expiresAt: timestamp("expires_at", { withTimezone: true }).notNull(),
    idleExpiresAt: timestamp("idle_expires_at", { withTimezone: true }).notNull(),
    revokedAt: timestamp("revoked_at", { withTimezone: true }),
    rotatedAt: timestamp("rotated_at", { withTimezone: true }),
    replacedBySessionId: varchar("replaced_by_session_id", { length: 26 }),
    userAgent: text("user_agent"),
    ipAddress: text("ip_address"),
  },
  (table) => [
    uniqueIndex("sessions_token_hash_uq").on(table.tokenHash),
    index("sessions_user_idx").on(table.userId),
    index("sessions_business_idx").on(table.businessId),
    index("sessions_expires_idx").on(table.expiresAt),
  ],
);

export const emailVerificationTokens = pgTable(
  "email_verification_tokens",
  {
    id: varchar("id", { length: 26 }).primaryKey(),
    userId: varchar("user_id", { length: 26 })
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    tokenHash: text("token_hash").notNull(),
    expiresAt: timestamp("expires_at", { withTimezone: true }).notNull(),
    usedAt: timestamp("used_at", { withTimezone: true }),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [
    uniqueIndex("email_verification_tokens_token_hash_uq").on(table.tokenHash),
    index("email_verification_tokens_user_idx").on(table.userId),
  ],
);

export const passwordResetTokens = pgTable(
  "password_reset_tokens",
  {
    id: varchar("id", { length: 26 }).primaryKey(),
    userId: varchar("user_id", { length: 26 })
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    tokenHash: text("token_hash").notNull(),
    expiresAt: timestamp("expires_at", { withTimezone: true }).notNull(),
    usedAt: timestamp("used_at", { withTimezone: true }),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [
    uniqueIndex("password_reset_tokens_token_hash_uq").on(table.tokenHash),
    index("password_reset_tokens_user_idx").on(table.userId),
  ],
);
