import express, { type Express, type Request, type Router } from "express";
import { apiReference } from "@scalar/express-api-reference";
import { loadEnv, type Env } from "@payrail/config";
import { getDb, type Db } from "@payrail/database";
import { getEmailPublisher, type EmailPublisher } from "@payrail/email-contracts";
import { createOpenApiSpec } from "./docs/openapi";
import { createErrorHandler, notFoundHandler } from "./middleware/error";
import { createCorsMiddleware } from "./middleware/cors";
import { requestContext } from "./middleware/request-context";
import { createProviderWebhookRouter, type ProviderWebhookRouterDependencies } from "./routes/webhook-ingress";
import { createV1Router } from "./routes/v1";
import type { ProviderRuntimeDependencies } from "./routes/v1/businesses";

export interface WebhookRouteMount {
  path: string;
  router: Router;
}

export interface CreateAppOptions {
  env?: Env;
  db?: Db;
  trustedOrigins?: readonly string[];
  /** Mounted before the global JSON parser so signatures are checked first. */
  webhookRoutes?: readonly WebhookRouteMount[];
  /** Mount production provider webhooks before the dashboard JSON parser. */
  webhookIngress?: boolean | ProviderWebhookRouterDependencies;
  /** Injected in tests; production uses the SQS-backed publisher. */
  emailPublisher?: EmailPublisher;
  /** Injected in tests; production uses KMS-backed encrypt/decrypt clients. */
  providerRuntime?: ProviderRuntimeDependencies;
}

export function parseTrustedOrigins(value: string | undefined): string[] {
  if (!value) return [];
  return value
    .split(",")
    .map((origin) => origin.trim())
    .filter(Boolean);
}

/**
 * Keep the original request bytes as a Buffer. Re-serializing the parsed JSON
 * body changes whitespace and key order and would break provider HMACs.
 */
export function installBodyParsing(app: Express): void {
  app.use(
    express.json({
      limit: "1mb",
      verify: (req, _res, buffer) => {
        (req as Request).rawBody = Buffer.from(buffer);
      },
    }),
  );
}

export function installErrorHandling(app: Express, env?: Env): void {
  app.use(notFoundHandler);
  app.use(createErrorHandler(env));
}

export function createApp(options: CreateAppOptions = {}): Express {
  const env = options.env ?? loadEnv();
  const trustedOrigins = options.trustedOrigins ?? parseTrustedOrigins(env.TRUSTED_ORIGINS);
  const db = options.db ?? (env.DATABASE_URL ? getDb(env.DATABASE_URL) : undefined);
  const app = express();

  app.disable("x-powered-by");
  app.use(requestContext);
  app.use(
    createCorsMiddleware({
      allowedOrigins: trustedOrigins,
      allowedMethods: ["GET", "POST", "PATCH", "DELETE", "OPTIONS"],
      allowedHeaders: [
        "Content-Type",
        "X-Request-Id",
        "X-CSRF-Token",
        "Authorization",
        "X-API-Key",
        "Paystack-Signature",
        "X-Paystack-Signature",
        "Verif-Hash",
      ],
    }),
  );

  if (options.webhookIngress) {
    const ingressDeps: ProviderWebhookRouterDependencies =
      typeof options.webhookIngress === "object" ? options.webhookIngress : {};
    app.use("/webhooks", createProviderWebhookRouter({ db, ...ingressDeps }));
  }

  for (const route of options.webhookRoutes ?? []) {
    app.use(route.path, route.router);
  }

  const openApiSpec = createOpenApiSpec({ env });
  app.get("/api/v1/openapi.json", (_req, res) => {
    res.type("application/json").json(openApiSpec);
  });
  app.use(
    "/api/v1/docs",
    apiReference({
      content: openApiSpec,
      pageTitle: "PayRail API Reference",
    }),
  );

  installBodyParsing(app);

  const emailPublisher = options.emailPublisher ?? getEmailPublisher(env.EMAIL_QUEUE_URL);
  app.use("/api/v1", createV1Router(db, env, emailPublisher, options.providerRuntime));
  installErrorHandling(app, env);

  return app;
}
