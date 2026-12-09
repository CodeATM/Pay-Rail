import type { Env } from "@payrail/config";
import type { CookieOptions, Request, Response } from "express";

export function getCookie(req: Request, name: string): string | undefined {
  const header = req.headers.cookie;
  if (!header) return undefined;
  for (const part of header.split(";")) {
    const [rawName, ...rest] = part.trim().split("=");
    if (rawName === name) {
      const rawValue = rest.join("=");
      try {
        return decodeURIComponent(rawValue);
      } catch {
        // A malformed percent escape must look like an absent cookie, not a 500.
        return undefined;
      }
    }
  }
  return undefined;
}

export function sessionCookieOptions(env: Env): CookieOptions {
  const secure = env.NODE_ENV === "production";
  const maxAgeMs = env.SESSION_MAX_AGE_DAYS * 24 * 60 * 60 * 1000;
  return {
    httpOnly: true,
    secure,
    sameSite: "lax",
    path: "/",
    maxAge: maxAgeMs,
  };
}

export function csrfCookieOptions(env: Env): CookieOptions {
  return {
    ...sessionCookieOptions(env),
    httpOnly: false,
  };
}

export function setAuthCookies(
  res: Response,
  env: Env,
  values: { sessionToken: string; csrfToken: string },
): void {
  res.cookie(env.SESSION_COOKIE_NAME, values.sessionToken, sessionCookieOptions(env));
  res.cookie(env.CSRF_COOKIE_NAME, values.csrfToken, csrfCookieOptions(env));
}

export function clearAuthCookies(res: Response, env: Env): void {
  const base = { path: "/" as const, sameSite: "lax" as const, secure: env.NODE_ENV === "production" };
  res.clearCookie(env.SESSION_COOKIE_NAME, { ...base, httpOnly: true });
  res.clearCookie(env.CSRF_COOKIE_NAME, { ...base, httpOnly: false });
}
