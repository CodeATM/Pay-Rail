import type { Env } from "@payrail/config";
import type { Db } from "@payrail/database";
import { AppError } from "@payrail/shared";
import { Router } from "express";
import { createApiKeyAuth } from "../../middleware/api-key-auth";
import { createSessionAuth } from "../../middleware/session-auth";
import { getEmailPublisher, type EmailPublisher } from "@payrail/email-contracts";
import { createV1AuthRouter } from "./auth";
import { createV1BusinessesRouter, type ProviderRuntimeDependencies } from "./businesses";
import { createV1HealthRouter } from "./health";
import { createV1PlatformRouter } from "./platform";

export function createV1Router(
  db: Db | undefined,
  env: Env,
  emailPublisher: EmailPublisher = getEmailPublisher(env.EMAIL_QUEUE_URL),
  providerRuntime: ProviderRuntimeDependencies = {},
): Router {
  const router = Router();
  router.use("/health", createV1HealthRouter(env));

  if (!db) {
    router.use((_req, _res, next) => {
      next(new AppError(503, "service_unavailable", "Database not configured"));
    });
    return router;
  }

  router.use(createApiKeyAuth(db));
  router.use(createSessionAuth(db, env));
  router.use("/auth", createV1AuthRouter(db, env, emailPublisher));
  router.use(
    "/businesses",
    createV1BusinessesRouter(db, env, emailPublisher, providerRuntime),
  );
  router.use("/platform", createV1PlatformRouter(db, env));
  return router;
}
