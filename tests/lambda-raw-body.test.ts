import express from "express";
import { describe, expect, it } from "vitest";
import { createApp } from "../apps/api/src/app";
import {
  createLambdaHandler,
  type LambdaEventLike,
} from "../apps/api/src/lambda";

const BODIES = [
  '{ "event" : "payment.succeeded", "data" : { "id" : "evt_1" } }',
  '{"data":{"id":"evt_1"},"event":"payment.succeeded"}',
  '{"event":"a\\"b","data":"line\\nbreak"}',
];

function createHarness(): {
  handler: ReturnType<typeof createLambdaHandler>;
  rawBody: () => Buffer | undefined;
} {
  let seenRawBody: Buffer | undefined;
  const router = express.Router();
  router.use(
    express.raw({
      type: "*/*",
      verify: (req, _res, buffer) => {
        (req as { rawBody?: Buffer }).rawBody = Buffer.from(buffer);
      },
    }),
  );
  router.post("/", (req, res) => {
    seenRawBody = req.rawBody;
    res.status(200).json({ ok: true });
  });

  const app = createApp({
    webhookRoutes: [{ path: "/webhooks/lambda", router }],
  });

  return {
    handler: createLambdaHandler(app),
    rawBody: () => seenRawBody,
  };
}

function lambdaEvent(body: unknown, isBase64Encoded = false): LambdaEventLike {
  return {
    version: "1.0",
    httpMethod: "POST",
    path: "/webhooks/lambda",
    headers: { "content-type": "application/octet-stream" },
    body,
    isBase64Encoded,
    requestContext: {
      requestId: "m4-raw-body-test",
      identity: { sourceIp: "127.0.0.1" },
    },
  };
}

describe("Lambda raw body readiness", () => {
  it("preserves exact bytes from string and base64 API Gateway bodies", async () => {
    const { handler, rawBody } = createHarness();

    for (const body of BODIES) {
      const expected = Buffer.from(body);

      const textResponse = await handler(lambdaEvent(body), {});
      expect(textResponse.statusCode).toBe(200);
      expect(rawBody()?.equals(expected)).toBe(true);

      const base64Response = await handler(
        lambdaEvent(expected.toString("base64"), true),
        {},
      );
      expect(base64Response.statusCode).toBe(200);
      expect(rawBody()?.equals(expected)).toBe(true);
    }
  });

  it("rejects object bodies instead of silently re-serializing them", async () => {
    const { handler, rawBody } = createHarness();
    const response = await handler(lambdaEvent({ event: "payment.succeeded" }), {});

    expect(response.statusCode).toBe(400);
    expect(JSON.parse(response.body).error.code).toBe("bad_request");
    expect(rawBody()).toBeUndefined();
  });
});
