import { createUlid } from "@payrail/shared";
import type { NextFunction, Request, Response } from "express";

export function requestContext(
  req: Request,
  res: Response,
  next: NextFunction,
): void {
  const supplied = req.header("x-request-id");
  req.requestId =
    supplied && /^[A-Za-z0-9._-]{1,128}$/.test(supplied)
      ? supplied
      : createUlid();
  res.setHeader("x-request-id", req.requestId);
  next();
}
