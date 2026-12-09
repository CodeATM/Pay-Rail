import type { Env } from "@payrail/config";
import type { NextFunction, Request, Response } from "express";
import { authorizeTenant } from "../../modules/tenancy/tenant.service";
import {
  withWebhookUrl,
  type WebhookUrlTarget,
} from "../../modules/providers/webhook-url";
import {
  createProviderConnection,
  deleteProviderConnection,
  getProviderConnection,
  listProviderConnections,
  rotateProviderConnection,
  validateProviderConnection,
  type ProviderConnectionDependencies,
} from "../../modules/providers/provider-connection.service";
import { sendNoContent, sendSuccess } from "../../utils/response";

async function authorizeBusiness(req: Request, deps: ProviderConnectionDependencies) {
  const auth = req.auth!;
  const tenant = await authorizeTenant(
    deps.db,
    {
      userId: auth.userId,
      businessId: auth.businessId,
      businessPublicId: auth.businessPublicId,
      authMethod: auth.authMethod,
    },
    req.params.businessPublicId,
    {
      statuses: ["active"],
      permission: "manage_providers",
      requireSession: true,
    },
  );
  return tenant.businessId;
}

export function createV1ProviderConnectionsController(
  deps: ProviderConnectionDependencies,
  env: Env,
) {
  const publicConnection = <T extends WebhookUrlTarget>(connection: T) => {
    // The one-time generated secret belongs at the response root, never inside
    // the reusable connection representation.
    const { generatedWebhookSecret, ...safeConnection } = connection as T & {
      generatedWebhookSecret?: string;
    };
    void generatedWebhookSecret;
    return withWebhookUrl(safeConnection, env);
  };

  return {
    async catalog(req: Request, res: Response, next: NextFunction): Promise<void> {
      try {
        await authorizeBusiness(req, deps);
        sendSuccess(req, res, { data: { providers: deps.registry.list() } });
      } catch (error) {
        next(error);
      }
    },

    async list(req: Request, res: Response, next: NextFunction): Promise<void> {
      try {
        const businessId = await authorizeBusiness(req, deps);
        const connections = await listProviderConnections(
          deps,
          req.auth!.userId,
          businessId,
        );
        sendSuccess(req, res, { data: { connections: connections.map(publicConnection) } });
      } catch (error) {
        next(error);
      }
    },

    async get(req: Request, res: Response, next: NextFunction): Promise<void> {
      try {
        const businessId = await authorizeBusiness(req, deps);
        const connection = await getProviderConnection(
          deps,
          businessId,
          req.params.connectionPublicId,
        );
        sendSuccess(req, res, { data: { connection: publicConnection(connection) } });
      } catch (error) {
        next(error);
      }
    },

    async create(req: Request, res: Response, next: NextFunction): Promise<void> {
      try {
        const businessId = await authorizeBusiness(req, deps);
        const connection = await createProviderConnection(
          deps,
          req.body,
          req.auth!.userId,
          businessId,
        );
        sendSuccess(req, res, {
          status: 201,
          data: {
            connection: publicConnection(connection),
            ...(connection.generatedWebhookSecret
              ? { webhook_secret_once: connection.generatedWebhookSecret }
              : {}),
          },
          message: "Provider connection created.",
        });
      } catch (error) {
        next(error);
      }
    },

    async validate(req: Request, res: Response, next: NextFunction): Promise<void> {
      try {
        const businessId = await authorizeBusiness(req, deps);
        const result = await validateProviderConnection(
          deps,
          req.params.connectionPublicId,
          req.auth!.userId,
          businessId,
        );
        sendSuccess(req, res, {
          data: { ...result, connection: publicConnection(result.connection) },
          message: "Provider credentials validated.",
        });
      } catch (error) {
        next(error);
      }
    },

    async rotate(req: Request, res: Response, next: NextFunction): Promise<void> {
      try {
        const businessId = await authorizeBusiness(req, deps);
        const connection = await rotateProviderConnection(
          deps,
          req.params.connectionPublicId,
          req.body,
          req.auth!.userId,
          businessId,
        );
        sendSuccess(req, res, {
          data: {
            connection: publicConnection(connection),
            ...(connection.generatedWebhookSecret
              ? { webhook_secret_once: connection.generatedWebhookSecret }
              : {}),
          },
          message: "Provider credentials rotated.",
        });
      } catch (error) {
        next(error);
      }
    },

    async delete(req: Request, res: Response, next: NextFunction): Promise<void> {
      try {
        const businessId = await authorizeBusiness(req, deps);
        await deleteProviderConnection(
          deps,
          req.params.connectionPublicId,
          req.auth!.userId,
          businessId,
        );
        sendNoContent(req, res);
      } catch (error) {
        next(error);
      }
    },
  };
}
