import type { NextFunction, Request, Response } from "express";
import type { ZodError, ZodSchema } from "zod";
import { BadRequestError, ValidationError } from "@payrail/shared";

interface ValidationDetails {
  formErrors: string[];
  fieldErrors: Record<string, string[]>;
}

/** Preserve nested paths so `address.country` is not reported as `address`. */
function validationDetails(error: ZodError): ValidationDetails {
  const details: ValidationDetails = { formErrors: [], fieldErrors: {} };

  for (const issue of error.issues) {
    if (issue.path.length === 0) {
      details.formErrors.push(issue.message);
      continue;
    }
    const key = issue.path.join(".");
    (details.fieldErrors[key] ??= []).push(issue.message);
  }

  return details;
}

export function validateBody<T>(schema: ZodSchema<T>) {
  return (req: Request, _res: Response, next: NextFunction): void => {
    const result = schema.safeParse(req.body);
    if (!result.success) {
      next(new ValidationError("Invalid request body", validationDetails(result.error)));
      return;
    }
    req.body = result.data as unknown as Request["body"];
    next();
  };
}

export function validateParams<T>(schema: ZodSchema<T>) {
  return (req: Request, _res: Response, next: NextFunction): void => {
    const result = schema.safeParse(req.params);
    if (!result.success) {
      next(new ValidationError("Invalid request parameters", validationDetails(result.error)));
      return;
    }
    req.params = result.data as unknown as Request["params"];
    next();
  };
}

export function requireJsonObject(req: Request): void {
  if (!req.body || typeof req.body !== "object" || Array.isArray(req.body)) {
    throw new BadRequestError("Request body must be a JSON object");
  }
}
