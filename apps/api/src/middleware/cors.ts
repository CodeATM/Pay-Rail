import type { NextFunction, Request, Response } from "express";

export interface CorsMiddlewareOptions {
  allowedOrigins: readonly string[];
  allowedMethods?: readonly string[];
  allowedHeaders?: readonly string[];
  maxAge?: number;
}

function assertOrigin(origin: string): string {
  const trimmed = origin.trim();
  if (!trimmed || trimmed === "*") {
    throw new Error("Trusted CORS origins must be explicit URLs; wildcard origins are not allowed.");
  }
  const parsed = new URL(trimmed);
  if ((parsed.protocol !== "https:" && parsed.protocol !== "http:") || parsed.origin !== trimmed) {
    throw new Error(`Invalid trusted CORS origin: ${trimmed}`);
  }
  return trimmed;
}

export function createCorsMiddleware(options: CorsMiddlewareOptions) {
  const allowedOrigins = new Set(options.allowedOrigins.map(assertOrigin));
  const allowedMethods = options.allowedMethods?.join(", ") ?? "GET, POST, PATCH, OPTIONS";
  const allowedHeaders =
    options.allowedHeaders?.join(", ") ?? "Content-Type, X-Request-Id, X-CSRF-Token";
  const maxAge = options.maxAge ?? 600;

  return (req: Request, res: Response, next: NextFunction): void => {
    const origin = req.headers.origin;
    if (typeof origin !== "string" || !allowedOrigins.has(origin)) {
      next();
      return;
    }

    res.setHeader("Access-Control-Allow-Origin", origin);
    res.setHeader("Access-Control-Allow-Credentials", "true");
    res.setHeader("Access-Control-Allow-Methods", allowedMethods);
    res.setHeader("Access-Control-Allow-Headers", allowedHeaders);
    res.setHeader("Access-Control-Max-Age", String(maxAge));
    res.setHeader("Vary", "Origin");

    if (req.method === "OPTIONS") {
      res.status(204).end();
      return;
    }
    next();
  };
}
