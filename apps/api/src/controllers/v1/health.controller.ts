import type { Env } from "@payrail/config";
import type { Request, Response } from "express";
import { nowUtc, toUtcIso } from "@payrail/shared";
import { sendSuccess } from "../../utils/response";

export function createV1HealthController(env: Env) {
  return {
    getHealth(req: Request, res: Response): void {
      sendSuccess(req, res, {
        data: {
          status: "ok",
          service: "payrail-api",
          version: "v1",
          environment: env.NODE_ENV,
          database: env.DATABASE_URL ? "configured" : "not_configured",
          time: toUtcIso(nowUtc()),
        },
      });
    },
  };
}
