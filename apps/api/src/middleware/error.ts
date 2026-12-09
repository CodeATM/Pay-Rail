import type { Env } from "@payrail/config";
import type { ErrorRequestHandler, Request, Response } from "express";
import { AppError } from "@payrail/shared";
import { logApiError } from "../logging/structured-log";

export const notFoundHandler = (req: Request, res: Response): void => {
  res.status(404).json({
    success: false,
    error: { code: "not_found", message: "Route not found" },
    request_id: req.requestId,
  });
};

function bodyParserStatus(error: unknown): number | undefined {
  const type = (error as { type?: string } | null)?.type;
  switch (type) {
    case "entity.parse.failed":
      return 400;
    case "entity.too.large":
      return 413;
    case "charset.unsupported":
    case "encoding.unsupported":
      return 415;
    case "entity.verify.failed":
      return 403;
    default:
      return undefined;
  }
}

function bodyParserMessage(status: number | undefined): string | undefined {
  switch (status) {
    case 400:
      return "Malformed request body";
    case 403:
      return "Request body rejected";
    case 413:
      return "Request body too large";
    case 415:
      return "Unsupported request body encoding";
    default:
      return undefined;
  }
}

function shouldIncludeDetails(env?: Env): boolean {
  return env?.LOG_ERROR_DETAILS === true && env.NODE_ENV !== "production";
}

export function createErrorHandler(env?: Env): ErrorRequestHandler {
  const logOptions = { includeDetails: shouldIncludeDetails(env) };

  return (error, req, res, _next) => {
    if (res.headersSent) {
      return;
    }

    const request = req as Request;

    if (error instanceof AppError) {
      logApiError(request, error, logOptions);
      const body: {
        success: false;
        error: { code: string; message: string; details?: unknown };
        request_id: string;
      } = {
        success: false,
        error: { code: error.code, message: error.message },
        request_id: request.requestId,
      };
      if (error.code === "validation_error" && error.details !== undefined) {
        body.error.details = error.details;
      }
      res.status(error.status).json(body);
      return;
    }

    const parserStatus = bodyParserStatus(error);
    const parserMessage = bodyParserMessage(parserStatus);
    if (parserStatus && parserMessage) {
      const code = parserStatus === 400 ? "bad_request" : "request_rejected";
      logApiError(request, new AppError(parserStatus, code, parserMessage), logOptions);
      res.status(parserStatus).json({
        success: false,
        error: { code, message: parserMessage },
        request_id: request.requestId,
      });
      return;
    }

    logApiError(request, error, logOptions);
    res.status(500).json({
      success: false,
      error: { code: "internal_error", message: "Internal server error" },
      request_id: request.requestId,
    });
  };
}

export const errorHandler: ErrorRequestHandler = createErrorHandler();
