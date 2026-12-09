import type { NextFunction, Request, Response } from "express";
import {
  createCompanyApiKey,
  listCompanyApiKeys,
  revokeCompanyApiKey,
  rotateCompanyApiKey,
  type CompanyApiKeyDependencies,
} from "../../modules/api-keys/company-api-key.service";
import { authIdentity } from "../../utils/auth-identity";
import { sendSuccess } from "../../utils/response";

export function createV1ApiKeysController(deps: CompanyApiKeyDependencies) {
  return {
    async list(req: Request, res: Response, next: NextFunction): Promise<void> {
      try {
        const keys = await listCompanyApiKeys(
          deps,
          authIdentity(req),
          req.params.businessPublicId,
        );
        sendSuccess(req, res, { data: keys });
      } catch (error) {
        next(error);
      }
    },

    async create(req: Request, res: Response, next: NextFunction): Promise<void> {
      try {
        const key = await createCompanyApiKey(
          deps,
          authIdentity(req),
          req.params.businessPublicId,
          req.body,
        );
        sendSuccess(req, res, {
          status: 201,
          data: key,
          message: "API key created. Copy it now; it will not be shown again.",
        });
      } catch (error) {
        next(error);
      }
    },

    async revoke(req: Request, res: Response, next: NextFunction): Promise<void> {
      try {
        const key = await revokeCompanyApiKey(
          deps,
          authIdentity(req),
          req.params.businessPublicId,
          req.params.apiKeyPublicId,
        );
        sendSuccess(req, res, { data: key, message: "API key revoked." });
      } catch (error) {
        next(error);
      }
    },

    async rotate(req: Request, res: Response, next: NextFunction): Promise<void> {
      try {
        const key = await rotateCompanyApiKey(
          deps,
          authIdentity(req),
          req.params.businessPublicId,
          req.params.apiKeyPublicId,
        );
        sendSuccess(req, res, {
          data: key,
          message: "API key rotated. Copy the new key now; it will not be shown again.",
        });
      } catch (error) {
        next(error);
      }
    },
  };
}
