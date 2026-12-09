import type { Request } from "express";
import type { AuthIdentity } from "../modules/tenancy/tenant.service";

/** Convert the request principal into the minimal tenant authorization input. */
export function authIdentity(req: Request): AuthIdentity {
  const auth = req.auth!;
  return {
    userId: auth.userId,
    businessId: auth.businessId,
    businessPublicId: auth.businessPublicId,
    authMethod: auth.authMethod,
    apiKeyId: auth.apiKeyId ?? null,
    apiKeyPublicId: auth.apiKeyPublicId ?? null,
  };
}
