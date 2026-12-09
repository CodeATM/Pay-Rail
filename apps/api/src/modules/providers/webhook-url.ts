import type { Env } from "@payrail/config";
import type { ProviderEnvironment, ProviderName } from "@payrail/providers";
import { AppError } from "@payrail/shared";

export interface WebhookUrlTarget {
  provider: ProviderName;
  environment: ProviderEnvironment;
  publicId: string;
}

/**
 * Webhook URLs always use the public connection identifier and the API origin.
 * Production must be configured explicitly; local and test runs fall back to
 * the configured listen port so generated URLs stay usable during development.
 */
export function resolveWebhookBaseUrl(env: Env): string {
  const configured = env.API_BASE_URL?.trim();
  if (configured) return configured.replace(/\/+$/, "");
  if (env.NODE_ENV !== "production") return `http://localhost:${env.PORT}`;
  throw new AppError(
    500,
    "configuration_error",
    "API_BASE_URL is required to generate provider webhook URLs",
  );
}

export function createWebhookUrl(env: Env, target: WebhookUrlTarget): string {
  const base = resolveWebhookBaseUrl(env);
  const path = `webhooks/${target.provider}/${target.environment}/${encodeURIComponent(target.publicId)}`;
  // Relative resolution preserves an optional path prefix in API_BASE_URL.
  return new URL(path, `${base}/`).toString();
}

export function withWebhookUrl<T extends WebhookUrlTarget>(
  connection: T,
  env: Env,
): T & { webhookUrl: string } {
  return { ...connection, webhookUrl: createWebhookUrl(env, connection) };
}
