import type { Env } from "@payrail/config";
import { Router } from "express";
import { createV1ProviderConnectionsController } from "../../controllers/v1/provider-connections.controller";
import { createCsrfProtection } from "../../middleware/csrf";
import { validateBody } from "../../middleware/validate";
import type { ProviderConnectionDependencies } from "../../modules/providers/provider-connection.service";
import {
  createProviderConnectionSchema,
  rotateProviderConnectionSchema,
} from "../../validations/v1/providers";

export function createV1ProviderConnectionsRouter(
  deps: ProviderConnectionDependencies,
  env: Env,
): Router {
  const router = Router({ mergeParams: true });
  const controller = createV1ProviderConnectionsController(deps, env);
  const csrf = createCsrfProtection(env);

  router.get("/", controller.catalog);
  router.get("/connections", controller.list);
  router.post("/connections", csrf, validateBody(createProviderConnectionSchema), controller.create);
  router.get("/connections/:connectionPublicId", controller.get);
  router.post("/connections/:connectionPublicId/validate", csrf, controller.validate);
  router.post(
    "/connections/:connectionPublicId/rotate",
    csrf,
    validateBody(rotateProviderConnectionSchema),
    controller.rotate,
  );
  router.delete("/connections/:connectionPublicId", csrf, controller.delete);

  return router;
}
