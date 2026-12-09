import type { NextFunction, Request, Response } from "express";
import { TooManyRequestsError } from "@payrail/shared";

interface Bucket {
  count: number;
  resetAt: number;
}

export interface RateLimitOptions {
  windowMs: number;
  max: number;
  keyPrefix?: string;
  key?: (req: Request) => string;
}

export function createRateLimit(options: RateLimitOptions) {
  const buckets = new Map<string, Bucket>();
  const prefix = options.keyPrefix ?? "rl";

  return (req: Request, _res: Response, next: NextFunction): void => {
    const now = Date.now();
    const id = options.key ? options.key(req) : req.ip || req.headers["x-forwarded-for"]?.toString() || "unknown";
    const key = `${prefix}:${id}`;
    const current = buckets.get(key);

    if (!current || current.resetAt <= now) {
      buckets.set(key, { count: 1, resetAt: now + options.windowMs });
      next();
      return;
    }

    if (current.count >= options.max) {
      next(new TooManyRequestsError("Too many requests"));
      return;
    }

    current.count += 1;
    next();
  };
}
