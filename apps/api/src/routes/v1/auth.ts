import type { Env } from "@payrail/config";
import type { Db } from "@payrail/database";
import { Router } from "express";
import { createV1AuthController } from "../../controllers/v1/auth.controller";
import { createV1MembersController } from "../../controllers/v1/members.controller";
import { getEmailPublisher, type EmailPublisher } from "@payrail/email-contracts";
import { createCsrfProtection } from "../../middleware/csrf";
import { createRateLimit } from "../../middleware/rate-limit";
import { requireAuth } from "../../middleware/session-auth";
import { validateBody } from "../../middleware/validate";
import {
  emailVerificationConfirmSchema,
  loginSchema,
  passwordResetConfirmSchema,
  passwordResetRequestSchema,
  registerSchema,
} from "../../validations/v1/auth";
import { acceptInvitationSchema } from "../../validations/v1/members";

export function createV1AuthRouter(
  db: Db,
  env: Env,
  emailPublisher: EmailPublisher = getEmailPublisher(env.EMAIL_QUEUE_URL),
): Router {
  const router = Router();
  const controller = createV1AuthController(db, env, emailPublisher);
  const membersController = createV1MembersController({ db, env, emailPublisher });
  const csrf = createCsrfProtection(env);
  const authLimit = createRateLimit({
    windowMs: env.RATE_LIMIT_WINDOW_MS,
    max: env.AUTH_RATE_LIMIT_MAX,
    keyPrefix: "auth",
  });
  const generalLimit = createRateLimit({
    windowMs: env.RATE_LIMIT_WINDOW_MS,
    max: env.RATE_LIMIT_MAX,
    keyPrefix: "v1",
  });
  const passwordResetLimit = createRateLimit({
    windowMs: env.RATE_LIMIT_WINDOW_MS,
    max: env.AUTH_RATE_LIMIT_MAX,
    keyPrefix: "password-reset",
  });

  router.use(generalLimit);
  router.post("/register", authLimit, validateBody(registerSchema), controller.register);
  router.post("/login", authLimit, validateBody(loginSchema), controller.login);
  router.post("/refresh", authLimit, csrf, controller.refresh);
  router.post("/logout", requireAuth, csrf, controller.logout);
  router.get("/session", requireAuth, controller.getSession);
  router.post(
    "/invitations/accept",
    authLimit,
    requireAuth,
    csrf,
    validateBody(acceptInvitationSchema),
    membersController.accept,
  );
  router.post(
    "/email-verification/request",
    requireAuth,
    csrf,
    controller.requestEmailVerification,
  );
  router.post(
    "/email-verification/confirm",
    authLimit,
    validateBody(emailVerificationConfirmSchema),
    controller.confirmEmailVerification,
  );
  router.post(
    "/password-reset/request",
    passwordResetLimit,
    validateBody(passwordResetRequestSchema),
    controller.requestPasswordReset,
  );
  router.post(
    "/password-reset/confirm",
    passwordResetLimit,
    validateBody(passwordResetConfirmSchema),
    controller.confirmPasswordReset,
  );

  return router;
}
