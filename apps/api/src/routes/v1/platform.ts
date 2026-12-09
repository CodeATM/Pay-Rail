import type { Env } from "@payrail/config";
import type { Db } from "@payrail/database";
import { Router } from "express";
import { createV1PlatformController } from "../../controllers/v1/platform.controller";
import { createCsrfProtection } from "../../middleware/csrf";
import { createRateLimit } from "../../middleware/rate-limit";
import { requireAuth, requirePlatformAdmin } from "../../middleware/session-auth";
import { validateBody } from "../../middleware/validate";
import { businessStatusSchema } from "../../validations/v1/platform";

export function createV1PlatformRouter(db: Db, env: Env): Router {
  const router = Router();
  const controller = createV1PlatformController({ db });
  const csrf = createCsrfProtection(env);
  const limit = createRateLimit({
    windowMs: env.RATE_LIMIT_WINDOW_MS,
    max: env.AUTH_RATE_LIMIT_MAX,
    keyPrefix: "platform",
    key: (req) => req.auth?.id ?? req.ip ?? "unknown",
  });

  router.use(limit, requireAuth, requirePlatformAdmin);
  router.patch(
    "/businesses/:businessPublicId/status",
    csrf,
    validateBody(businessStatusSchema),
    controller.changeStatus,
  );

  return router;
}
