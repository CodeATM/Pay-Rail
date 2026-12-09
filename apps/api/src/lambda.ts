import type { Express } from "express";
import serverless from "serverless-http";

export interface LambdaEventLike {
  body?: unknown;
  isBase64Encoded?: boolean;
  [key: string]: unknown;
}

export interface LambdaResponseLike {
  statusCode: number;
  headers?: Record<string, string>;
  body: string;
}

export type LambdaHandlerLike = (
  event: LambdaEventLike,
  context: unknown,
) => Promise<LambdaResponseLike>;

/**
 * API Gateway string and base64 bodies become Buffers without re-serialization.
 * An object body has already lost its exact bytes, so reject it explicitly
 * instead of letting the adapter silently JSON.stringify it.
 */
export function createLambdaHandler(app: Express): LambdaHandlerLike {
  const handler = serverless(app, {
    request: (request: unknown) => {
      const incoming = request as { body?: unknown; rawBody?: Buffer };
      if (Buffer.isBuffer(incoming.body)) {
        incoming.rawBody = Buffer.from(incoming.body);
      }
    },
  }) as unknown as LambdaHandlerLike;

  return async (event, context) => {
    if (
      event &&
      typeof event.body === "object" &&
      event.body !== null &&
      !Buffer.isBuffer(event.body)
    ) {
      return {
        statusCode: 400,
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          success: false,
          error: {
            code: "bad_request",
            message: "Raw request body is unavailable",
          },
        }),
      };
    }

    return handler(event, context);
  };
}
