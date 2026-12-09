import type { NextFunction, Request, Response } from "express";
import {
  changeBusinessStatus,
  type PlatformAdminDependencies,
} from "../../modules/platform/platform.service";
import { sendSuccess } from "../../utils/response";

export function createV1PlatformController(deps: PlatformAdminDependencies) {
  return {
    async changeStatus(req: Request, res: Response, next: NextFunction): Promise<void> {
      try {
        const result = await changeBusinessStatus(
          deps,
          req.auth!.userId,
          req.params.businessPublicId,
          req.body,
        );
        sendSuccess(req, res, {
          data: { business: result },
          message: "Business status updated.",
        });
      } catch (error) {
        next(error);
      }
    },
  };
}
