import { Router } from "express";
import type { Env } from "@payrail/config";
import { nowUtc, toUtcIso } from "@payrail/shared";
import { sendSuccess } from "../utils/response";

export function createHealthRouter(env: Env): Router {
  const router = Router();

  router.get("/", (req, res) => {
    sendSuccess(req, res, {
      data: {
        status: "ok",
        service: "payrail-api",
        environment: env.NODE_ENV,
        database: env.DATABASE_URL ? "configured" : "not_configured",
        time: toUtcIso(nowUtc()),
      },
    });
  });

  return router;
}
