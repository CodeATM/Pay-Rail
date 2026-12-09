import type { Env } from "@payrail/config";
import type { Db } from "@payrail/database";
import { Router } from "express";
import { createV1ApiKeysController } from "../../controllers/v1/api-keys.controller";
import { createCsrfProtection } from "../../middleware/csrf";
import { validateBody, validateParams } from "../../middleware/validate";
import {
  apiKeyPublicIdSchema,
  createApiKeySchema,
} from "../../validations/v1/api-keys";

export function createV1ApiKeysRouter(db: Db, env: Env): Router {
  const router = Router({ mergeParams: true });
  const controller = createV1ApiKeysController({ db, env });
  const csrf = createCsrfProtection(env);

  router.get("/", controller.list);
  router.post("/", csrf, validateBody(createApiKeySchema), controller.create);
  router.post(
    "/:apiKeyPublicId/revoke",
    csrf,
    validateParams(apiKeyPublicIdSchema),
    controller.revoke,
  );
  router.post(
    "/:apiKeyPublicId/rotate",
    csrf,
    validateParams(apiKeyPublicIdSchema),
    controller.rotate,
  );

  return router;
}
