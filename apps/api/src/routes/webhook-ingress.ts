import { loadEnv } from "@payrail/config";
import { getDb } from "@payrail/database";
import express, { type NextFunction, type Request, type Response, type Router } from "express";
import { getProviderCredentialDecryptor } from "../modules/providers/provider-credential-decryptor";
import {
  WEBHOOK_BODY_LIMIT,
  ingestProviderWebhook,
  type WebhookIngressDependencies,
  type WebhookProvider,
} from "../modules/providers/webhook-ingestion.service";
import { sendSuccess } from "../utils/response";

export type ProviderWebhookRouterDependencies = Partial<WebhookIngressDependencies>;

function requestHeaders(req: Request): Record<string, string | undefined> {
  const headers: Record<string, string | undefined> = {};
  for (const [name, value] of Object.entries(req.headers)) {
    // Provider signature headers must be single-valued.
    if (typeof value === "string") headers[name.toLowerCase()] = value;
  }
  return headers;
}

function resolveDependencies(deps: ProviderWebhookRouterDependencies): WebhookIngressDependencies {
  const env = deps.db ? undefined : loadEnv();
  const databaseUrl = env?.DATABASE_URL;
  const db = deps.db ?? (databaseUrl ? getDb(databaseUrl) : undefined);
  if (!db) throw new Error("DATABASE_URL is required for webhook ingestion");
  return {
    ...deps,
    db,
    decryptor: deps.decryptor ?? getProviderCredentialDecryptor(),
  };
}

/**
 * Public provider callback routes. These are mounted before the dashboard JSON
 * parser; only the provider's own signature can authenticate an event.
 */
export function createProviderWebhookRouter(
  deps: ProviderWebhookRouterDependencies = {},
): Router {
  const router = express.Router();
  const webhookDependencies = resolveDependencies(deps);
  const rawBody = express.raw({
    type: "*/*",
    limit: WEBHOOK_BODY_LIMIT,
    verify: (req, _res, buffer) => {
      (req as Request).rawBody = Buffer.from(buffer);
    },
  });

  const handle = (provider: WebhookProvider) =>
    async (req: Request, res: Response, next: NextFunction): Promise<void> => {
      try {
        const result = await ingestProviderWebhook(webhookDependencies, {
          provider,
          environment: req.params.environment,
          publicId: req.params.publicId,
          rawBody: req.rawBody,
          headers: requestHeaders(req),
          requestId: req.requestId,
        });
        sendSuccess(req, res, {
          data: {
            received: true,
            ...(result.duplicate
              ? {}
              : {
                  event_id: result.eventId,
                  event_public_id: result.eventPublicId,
                }),
            event_type: result.eventType,
            category: result.category,
            duplicate: result.duplicate,
          },
        });
      } catch (error) {
        next(error);
      }
    };

  router.post("/paystack/:environment/:publicId", rawBody, handle("paystack"));
  router.post("/flutterwave/:environment/:publicId", rawBody, handle("flutterwave"));

  return router;
}
