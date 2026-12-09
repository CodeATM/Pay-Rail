import express, { type Request, type Response, type Router } from "express";
import { BadRequestError } from "@payrail/shared";
import { requireWebhookSignature, type WebhookSignatureOptions } from "../middleware/webhook-signature";

export interface CreateWebhookRouterOptions extends WebhookSignatureOptions {
  handler: (req: Request, res: Response) => void | Promise<void>;
}

/**
 * Webhook ingress pipeline:
 *
 *   1. capture the exact request bytes;
 *   2. verify the provider signature against those bytes;
 *   3. only then parse JSON and invoke the handler.
 *
 * This ordering prevents malformed or attacker-controlled JSON from being
 * interpreted before authentication succeeds.
 */
export function createWebhookRouter(options: CreateWebhookRouterOptions): Router {
  const router = express.Router();

  router.use(
    express.raw({
      type: "*/*",
      limit: "1mb",
      verify: (req, _res, buffer) => {
        (req as Request).rawBody = Buffer.from(buffer);
      },
    }),
  );
  router.use(requireWebhookSignature(options));
  router.use((req, _res, next) => {
    try {
      if (!Buffer.isBuffer(req.body)) {
        throw new BadRequestError("Webhook body is not available for parsing");
      }
      try {
        req.body = JSON.parse(req.body.toString("utf8")) as unknown;
      } catch {
        throw new BadRequestError("Malformed webhook JSON body");
      }
      next();
    } catch (error) {
      next(error);
    }
  });
  router.post("/", options.handler);

  return router;
}
