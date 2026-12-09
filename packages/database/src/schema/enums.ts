import { pgEnum } from "drizzle-orm/pg-core";

export const providerName = pgEnum("provider_name", [
  "paystack",
  "flutterwave",
  "remita",
  "bachs",
]);

export const businessStatus = pgEnum("business_status", [
  "active",
  "suspended",
  "pending",
  "rejected",
]);

export const businessEnvironment = pgEnum("business_environment", [
  "sandbox",
  "production",
]);

/** Provider connection mode. Set at creation and never changed. */
export const connectionEnvironment = pgEnum("connection_environment", [
  "test",
  "live",
]);

export const userRole = pgEnum("user_role", ["owner", "admin", "member"]);

export const membershipStatus = pgEnum("membership_status", [
  "active",
  "inactive",
]);

export const accountStatus = pgEnum("account_status", [
  "active",
  "paused",
  "disconnected",
]);

export const verificationStatus = pgEnum("verification_status", [
  "pending",
  "verified",
  "failed",
  "not_applicable",
]);

export const deliveryStatus = pgEnum("delivery_status", [
  "pending",
  "in_flight",
  "succeeded",
  "failed",
  "dead_lettered",
]);

export const outboxStatus = pgEnum("outbox_status", [
  "pending",
  "published",
  "failed",
]);

export const reconciliationStatus = pgEnum("reconciliation_status", [
  "pending",
  "running",
  "completed",
  "failed",
]);

export const issueStatus = pgEnum("issue_status", [
  "open",
  "investigating",
  "resolved",
  "ignored",
]);
