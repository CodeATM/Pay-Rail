import type { Env } from "@payrail/config";
import { Router } from "express";
import { createV1HealthController } from "../../controllers/v1/health.controller";

export function createV1HealthRouter(env: Env): Router {
  const router = Router();
  const controller = createV1HealthController(env);

  router.get("/", controller.getHealth);

  return router;
}
