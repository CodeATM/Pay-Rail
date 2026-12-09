import type { Env } from "@payrail/config";
import type { Db } from "@payrail/database";
import { Router } from "express";
import type { EmailPublisher } from "@payrail/email-contracts";
import { createV1MembersController } from "../../controllers/v1/members.controller";
import { createCsrfProtection } from "../../middleware/csrf";
import { validateBody, validateParams } from "../../middleware/validate";
import {
  changeMemberRoleSchema,
  inviteMemberSchema,
  memberPublicIdSchema,
} from "../../validations/v1/members";

export function createV1MembersRouter(
  db: Db,
  env: Env,
  emailPublisher: EmailPublisher,
): Router {
  const router = Router({ mergeParams: true });
  const controller = createV1MembersController({ db, env, emailPublisher });
  const csrf = createCsrfProtection(env);

  router.get("/", controller.list);
  router.post("/", csrf, validateBody(inviteMemberSchema), controller.invite);
  router.delete(
    "/:userPublicId",
    csrf,
    validateParams(memberPublicIdSchema),
    controller.remove,
  );
  router.patch(
    "/:userPublicId",
    csrf,
    validateBody(changeMemberRoleSchema),
    controller.changeRole,
  );
  router.post(
    "/:userPublicId/transfer-ownership",
    csrf,
    validateParams(memberPublicIdSchema),
    controller.transfer,
  );

  return router;
}
