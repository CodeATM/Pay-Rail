import type { Env } from "@payrail/config";
import type { NextFunction, Request, Response } from "express";
import { CsrfError, safeEqualHex, safeEqualText } from "@payrail/shared";
import { getCookie } from "../modules/identity/cookies";
import { hashToken } from "../modules/identity/tokens";

const SAFE_METHODS = new Set(["GET", "HEAD", "OPTIONS"]);

export function createCsrfProtection(env: Env) {
  return (req: Request, _res: Response, next: NextFunction): void => {
    // Machine-to-machine API keys do not use cookies, so browser CSRF checks
    // do not apply. Session requests keep the full double-submit cookie check.
    if (!req.auth || req.auth.authMethod === "api_key") {
      next();
      return;
    }
    if (SAFE_METHODS.has(req.method.toUpperCase())) {
      next();
      return;
    }
    const header = req.get("x-csrf-token");
    const cookie = getCookie(req, env.CSRF_COOKIE_NAME);
    if (!header || !cookie || !safeEqualText(header, cookie)) {
      next(new CsrfError("Invalid CSRF token"));
      return;
    }
    const sessionHash = (req as Request & { sessionCsrfHash?: string }).sessionCsrfHash;
    const providedHash = hashToken(header);
    if (!sessionHash || !safeEqualHex(sessionHash, providedHash)) {
      next(new CsrfError("Invalid CSRF token"));
      return;
    }
    next();
  };
}
