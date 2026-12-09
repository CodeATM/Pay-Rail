import type { Db } from "@payrail/database";
import type { NextFunction, Request, Response } from "express";
import type { EmailPublisher } from "@payrail/email-contracts";
import { listTenantAudit } from "../../modules/audit/audit.service";
import {
  createBusiness,
  getBusinessForUser,
  listBusinessesForUser,
  updateBusinessForUser,
} from "../../modules/business/business.service";
import { authorizeTenant } from "../../modules/tenancy/tenant.service";
import { authIdentity } from "../../utils/auth-identity";
import { sendSuccess } from "../../utils/response";

type BusinessRecord = {
  id: string;
  publicId: string;
  name: string;
  slug: string;
  email: string;
  environment: string;
  status: string;
  createdAt: Date;
  updatedAt: Date;
};

function toPublicBusiness(business: BusinessRecord) {
  return {
    public_id: business.publicId,
    name: business.name,
    slug: business.slug,
    email: business.email,
    environment: business.environment,
    status: business.status,
    created_at: business.createdAt,
    updated_at: business.updatedAt,
  };
}

export function createV1BusinessesController(
  db: Db,
  emailPublisher: EmailPublisher,
  liveMode: boolean,
) {
  return {
    async create(req: Request, res: Response, next: NextFunction): Promise<void> {
      try {
        const business = await createBusiness(
          db,
          {
            userId: req.auth!.userId,
            name: req.body.name,
            email: req.body.email,
            environment: req.body.environment,
            address: req.body.address,
          },
          emailPublisher,
          liveMode,
        );
        sendSuccess(req, res, {
          status: 201,
          data: { business: toPublicBusiness(business as BusinessRecord) },
          message: "Business created successfully.",
        });
      } catch (error) {
        next(error);
      }
    },

    async list(req: Request, res: Response, next: NextFunction): Promise<void> {
      try {
        const rows = await listBusinessesForUser(db, req.auth!.userId);
        sendSuccess(req, res, {
          data: {
            businesses: rows.map((business) => toPublicBusiness(business as BusinessRecord)),
          },
        });
      } catch (error) {
        next(error);
      }
    },

    async get(req: Request, res: Response, next: NextFunction): Promise<void> {
      try {
        const business = await getBusinessForUser(
          db,
          authIdentity(req),
          req.params.businessPublicId,
        );
        sendSuccess(req, res, {
          data: { business: toPublicBusiness(business as BusinessRecord) },
        });
      } catch (error) {
        next(error);
      }
    },

    async update(req: Request, res: Response, next: NextFunction): Promise<void> {
      try {
        const business = await updateBusinessForUser(
          db,
          authIdentity(req),
          req.params.businessPublicId,
          req.body,
        );
        sendSuccess(req, res, {
          data: { business: toPublicBusiness(business as BusinessRecord) },
          message: "Business updated successfully.",
        });
      } catch (error) {
        next(error);
      }
    },

    async listAudit(req: Request, res: Response, next: NextFunction): Promise<void> {
      try {
        const tenant = await authorizeTenant(db, authIdentity(req), req.params.businessPublicId, {
          statuses: ["pending", "active", "suspended", "rejected"],
          permission: "view_audit",
        });
        const events = await listTenantAudit(db, tenant.businessId);
        sendSuccess(req, res, { data: { events } });
      } catch (error) {
        next(error);
      }
    },
  };
}
