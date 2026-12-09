import type { Env } from "@payrail/config";
import type { Db } from "@payrail/database";
import { Router } from "express";
import { getEmailPublisher, type EmailPublisher } from "@payrail/email-contracts";
import {
  providerRegistry,
  type ProviderRegistry,
} from "@payrail/providers";
import type { ProviderCredentialEncryptor } from "@payrail/provider-credentials/encrypt";
import type { ProviderCredentialDecryptor } from "@payrail/provider-credentials/decrypt";
import { createV1BusinessesController } from "../../controllers/v1/businesses.controller";
import { createCsrfProtection } from "../../middleware/csrf";
import { createRateLimit } from "../../middleware/rate-limit";
import { requireAuth } from "../../middleware/session-auth";
import { validateBody } from "../../middleware/validate";
import { getProviderCredentialDecryptor } from "../../modules/providers/provider-credential-decryptor";
import { getProviderCredentialEncryptor } from "../../modules/providers/provider-credential-encryptor";
import { createV1ApiKeysRouter as createApiKeysRouter } from "./api-keys";
import { createV1MembersRouter } from "./members";
import { createV1ProviderConnectionsRouter } from "./provider-connections";
import { createBusinessSchema, updateBusinessSchema } from "../../validations/v1/businesses";

export interface ProviderRuntimeDependencies {
  registry?: ProviderRegistry;
  encryptor?: ProviderCredentialEncryptor;
  decryptor?: ProviderCredentialDecryptor;
}

export function createV1BusinessesRouter(
  db: Db,
  env: Env,
  emailPublisher: EmailPublisher = getEmailPublisher(env.EMAIL_QUEUE_URL),
  providerRuntime: ProviderRuntimeDependencies = {},
): Router {
  const router = Router();
  const controller = createV1BusinessesController(
    db,
    emailPublisher,
    env.NODE_ENV === "production",
  );
  const csrf = createCsrfProtection(env);
  const limit = createRateLimit({
    windowMs: env.RATE_LIMIT_WINDOW_MS,
    max: env.RATE_LIMIT_MAX,
    keyPrefix: "biz",
    // Throttle anonymous callers too; authenticated principals get their own bucket.
    key: (req) => req.auth?.id ?? req.ip ?? req.headers["x-forwarded-for"]?.toString() ?? "unknown",
  });
  const providerDeps = {
    db,
    registry: providerRuntime.registry ?? providerRegistry,
    encryptor:
      providerRuntime.encryptor ??
      getProviderCredentialEncryptor(env.PROVIDER_CREDENTIALS_KMS_KEY_ID),
    decryptor: providerRuntime.decryptor ?? getProviderCredentialDecryptor(),
  };

  router.use(limit, requireAuth);
  router.post("/", csrf, validateBody(createBusinessSchema), controller.create);
  router.get("/", controller.list);
  router.get("/:businessPublicId", controller.get);
  router.patch(
    "/:businessPublicId",
    csrf,
    validateBody(updateBusinessSchema),
    controller.update,
  );
  router.get("/:businessPublicId/audit", controller.listAudit);
  router.use(
    "/:businessPublicId/providers",
    createV1ProviderConnectionsRouter(providerDeps, env),
  );
  router.use("/:businessPublicId/members", createV1MembersRouter(db, env, emailPublisher));
  router.use("/:businessPublicId/api-keys", createApiKeysRouter(db, env));

  return router;
}
