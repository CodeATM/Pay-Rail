import { z } from "zod";

const optionalUrl = z
  .union([z.string().url(), z.literal("")])
  .optional()
  .transform((value) => (value && value.length > 0 ? value : undefined));

const optionalString = z
  .union([z.string(), z.literal("")])
  .optional()
  .transform((value) => (value && value.length > 0 ? value : undefined));

const booleanString = z
  .union([z.boolean(), z.enum(["true", "false"])])
  .transform((value) => (typeof value === "boolean" ? value : value === "true"));

export const envSchema = z.object({
  NODE_ENV: z
    .enum(["development", "test", "production"])
    .default("development"),
  DATABASE_URL: optionalUrl,
  DATABASE_URL_DIRECT: optionalUrl,
  PORT: z.coerce.number().int().positive().max(65_535).default(3000),
  LOG_LEVEL: z
    .enum(["debug", "info", "warn", "error", "silent"])
    .default("info"),
  /** Opt in to redacted error messages/stacks in non-production logs. */
  LOG_ERROR_DETAILS: booleanString.default(false),
  TRUSTED_ORIGINS: z.string().default(""),
  AWS_REGION: z.string().min(1).default("eu-north-1"),
  SESSION_COOKIE_NAME: z.string().min(1).default("payrail_session"),
  CSRF_COOKIE_NAME: z.string().min(1).default("payrail_csrf"),
  SESSION_MAX_AGE_DAYS: z.coerce.number().int().positive().default(7),
  SESSION_IDLE_MINUTES: z.coerce.number().int().positive().default(30),
  EMAIL_VERIFICATION_TTL_MINUTES: z.coerce.number().int().positive().default(60),
  PASSWORD_RESET_TTL_MINUTES: z.coerce.number().int().positive().default(15),
  INVITATION_TTL_MINUTES: z.coerce.number().int().positive().default(7 * 24 * 60),
  COMPANY_API_KEY_TTL_DAYS: z.coerce.number().int().positive().default(365),
  RATE_LIMIT_WINDOW_MS: z.coerce.number().int().positive().default(60_000),
  RATE_LIMIT_MAX: z.coerce.number().int().positive().default(60),
  AUTH_RATE_LIMIT_MAX: z.coerce.number().int().positive().default(10),
  EMAIL_FROM: optionalString,
  APP_BASE_URL: optionalUrl,
  /** Public API origin used to generate provider webhook URLs. */
  API_BASE_URL: optionalUrl,
  EMAIL_QUEUE_URL: optionalUrl,
  /** KMS key id or alias, for example alias/payrail-provider-credentials-dev. */
  PROVIDER_CREDENTIALS_KMS_KEY_ID: optionalString,
  STAGE_NAME: optionalString,
});

export type Env = z.infer<typeof envSchema>;

export function loadEnv(source: NodeJS.ProcessEnv = process.env): Env {
  const parsed = envSchema.safeParse(source);
  if (!parsed.success) {
    const issues = parsed.error.issues
      .map((issue) => `${issue.path.join(".") || "(root)"}: ${issue.message}`)
      .join("; ");
    throw new Error(`Invalid environment configuration: ${issues}`);
  }
  return parsed.data;
}

export function requireDatabaseUrl(env: Env): string {
  if (!env.DATABASE_URL) {
    throw new Error(
      "DATABASE_URL is not set. Copy .env.example to .env or run `npm run db:local:up`.",
    );
  }
  return env.DATABASE_URL;
}

export const BUSINESS_ENVIRONMENTS = ["sandbox", "production"] as const;
export type BusinessEnvironment = (typeof BUSINESS_ENVIRONMENTS)[number];
