import { createHmac } from "node:crypto";
import express from "express";
import request from "supertest";
import { describe, expect, it, vi } from "vitest";
import { AppError } from "@payrail/shared";
import { z } from "zod";
import { createApp, installBodyParsing, installErrorHandling } from "../apps/api/src/app";
import { logApiError, logStructured, redactForLog } from "../apps/api/src/logging/structured-log";
import { requestContext } from "../apps/api/src/middleware/request-context";
import { validateBody } from "../apps/api/src/middleware/validate";
import { verifyWebhookSignature } from "../apps/api/src/middleware/webhook-signature";
import { createWebhookRouter } from "../apps/api/src/routes/webhook";

describe("API foundation", () => {
  const app = createApp();

  it("reports a healthy process on versioned health route", async () => {
    const response = await request(app).get("/api/v1/health");

    expect(response.status).toBe(200);
    expect(response.body.success).toBe(true);
    expect(response.body.request_id).toBe(response.headers["x-request-id"]);
    expect(response.body.data).toMatchObject({
      status: "ok",
      service: "payrail-api",
      version: "v1",
    });
    expect(response.body.data.time).toMatch(/Z$/);
  });

  it("attaches a request id to responses", async () => {
    const response = await request(app)
      .get("/api/v1/health")
      .set("x-request-id", "test-request-1");

    expect(response.headers["x-request-id"]).toBe("test-request-1");
    expect(response.body.request_id).toBe("test-request-1");
  });

  it("returns a structured 404 for unknown routes", async () => {
    const response = await request(app).get("/does-not-exist");

    expect(response.status).toBe(404);
    expect(response.body).toMatchObject({
      success: false,
      error: { code: "not_found" },
    });
    expect(response.body.request_id).toEqual(expect.any(String));
  });

  it("rejects malformed JSON before it reaches a handler", async () => {
    const response = await request(app)
      .post("/api/v1/health")
      .set("content-type", "application/json")
      .send("{broken");

    expect(response.status).toBe(400);
    expect(response.body).toMatchObject({
      success: false,
      error: { code: "bad_request" },
    });
  });
});

describe("webhook signature verification", () => {
  const secret = "webhook-test-secret";
  const header = "x-webhook-signature";
  const prefix = "sha256=";

  function signatureFor(body: Buffer): string {
    return `${prefix}${createHmac("sha256", secret).update(body).digest("hex")}`;
  }

  function createWebhookApp(handler: (body: unknown, rawBody: Buffer | undefined) => void) {
    const app = express();
    app.use(requestContext);
    app.use(
      "/webhooks/test",
      createWebhookRouter({
        secret,
        header,
        prefix,
        handler: (req, res) => {
          handler(req.body, req.rawBody);
          res.status(200).json({ ok: true });
        },
      }),
    );
    installErrorHandling(app);
    return app;
  }

  it("verifies HMACs against exact bytes, including invalid UTF-8", () => {
    const rawBody = Buffer.from([0xff, 0xfe, 0x7b, 0x22, 0x61, 0x22, 0x3a, 0x31, 0x7d]);

    expect(
      verifyWebhookSignature({ rawBody, signature: signatureFor(rawBody), secret, prefix }),
    ).toBe(true);
    expect(
      verifyWebhookSignature({
        rawBody: Buffer.from([0xff, 0xfe, 0x22]),
        signature: signatureFor(rawBody),
        secret,
        prefix,
      }),
    ).toBe(false);
  });

  it("rejects missing, malformed or incorrectly prefixed signatures", () => {
    const rawBody = Buffer.from(JSON.stringify({ event: "test" }));

    expect(verifyWebhookSignature({ rawBody, signature: undefined, secret, prefix })).toBe(false);
    expect(verifyWebhookSignature({ rawBody, signature: "sha256=abc", secret, prefix })).toBe(false);
    expect(
      verifyWebhookSignature({
        rawBody,
        signature: signatureFor(rawBody).replace(prefix, ""),
        secret,
        prefix,
      }),
    ).toBe(false);
  });

  it("verifies the signature before parsing JSON or calling the handler", async () => {
    const handler = vi.fn();
    const app = createWebhookApp(handler);
    const body = "{\"event\":broken";

    const response = await request(app)
      .post("/webhooks/test")
      .set("content-type", "application/octet-stream")
      .set(header, `sha256=${"0".repeat(64)}`)
      .send(Buffer.from(body));

    expect(response.status).toBe(401);
    expect(response.body.error.code).toBe("unauthorized");
    expect(handler).not.toHaveBeenCalled();
  });

  it("returns a structured 400 for malformed JSON with a valid signature", async () => {
    const handler = vi.fn();
    const app = createWebhookApp(handler);
    const body = "{\"event\":broken";

    const response = await request(app)
      .post("/webhooks/test")
      .set("content-type", "application/octet-stream")
      .set(header, signatureFor(Buffer.from(body)))
      .send(Buffer.from(body));

    expect(response.status).toBe(400);
    expect(response.body.error.code).toBe("bad_request");
    expect(handler).not.toHaveBeenCalled();
  });

  it("parses JSON only after a valid signature and preserves raw bytes", async () => {
    let seenBody: unknown;
    let seenRawBody: Buffer | undefined;
    const app = createWebhookApp((body, rawBody) => {
      seenBody = body;
      seenRawBody = rawBody;
    });
    const body = '{ "event" : "payment.succeeded" }';

    const response = await request(app)
      .post("/webhooks/test")
      .set("content-type", "application/octet-stream")
      .set(header, signatureFor(Buffer.from(body)))
      .send(Buffer.from(body));

    expect(response.status).toBe(200);
    expect(seenBody).toEqual({ event: "payment.succeeded" });
    expect(Buffer.isBuffer(seenRawBody)).toBe(true);
    expect(seenRawBody?.toString("utf8")).toBe(body);
  });
});

describe("raw request body readiness", () => {
  const bodies = [
    '{ "event" : "payment.succeeded", "data" : { "id" : "evt_1" } }',
    '{"data":{"id":"evt_1"},"event":"payment.succeeded"}',
    '{"event":"a\\"b","data":"line\\nbreak"}',
  ];

  it("keeps exact bytes on mounted webhook routes before JSON parsing", async () => {
    for (const body of bodies) {
      let seenRawBody: Buffer | undefined;
      const router = express.Router();
      router.use(
        express.raw({
          type: "*/*",
          verify: (req, _res, buffer) => {
            seenRawBody = Buffer.from(buffer);
            (req as { rawBody?: Buffer }).rawBody = Buffer.from(buffer);
          },
        }),
      );
      router.post("/", (_req, res) => {
        res.status(200).json({ ok: true });
      });

      const app = createApp({
        webhookRoutes: [{ path: "/webhooks/raw", router }],
      });
      const response = await request(app)
        .post("/webhooks/raw")
        .set("content-type", "application/octet-stream")
        .send(Buffer.from(body));

      expect(response.status).toBe(200);
      expect(Buffer.isBuffer(seenRawBody)).toBe(true);
      expect(seenRawBody?.equals(Buffer.from(body))).toBe(true);
    }
  });

  it("keeps exact bytes alongside parsed JSON on normal application routes", async () => {
    const app = express();
    installBodyParsing(app);
    app.post("/json", (req, res) => {
      res.status(200).json({
        parsed: req.body,
        raw: req.rawBody?.toString("utf8"),
      });
    });
    installErrorHandling(app);

    for (const body of bodies) {
      const response = await request(app)
        .post("/json")
        .set("content-type", "application/json")
        .send(body);

      expect(response.status).toBe(200);
      expect(response.body.raw).toBe(body);
      expect(response.body.parsed).toEqual(JSON.parse(body));
    }
  });
});

describe("CORS", () => {
  const app = createApp({ trustedOrigins: ["https://app.example.com"] });

  it("allows only explicitly configured origins", async () => {
    const allowed = await request(app).get("/api/v1/health").set("origin", "https://app.example.com");
    const denied = await request(app).get("/api/v1/health").set("origin", "https://evil.example.com");

    expect(allowed.headers["access-control-allow-origin"]).toBe("https://app.example.com");
    expect(allowed.headers.vary).toBe("Origin");
    expect(denied.headers["access-control-allow-origin"]).toBeUndefined();
  });

  it("answers preflight requests without reaching application routes", async () => {
    const response = await request(app)
      .options("/api/v1/health")
      .set("origin", "https://app.example.com")
      .set("access-control-request-method", "GET");

    expect(response.status).toBe(204);
    expect(response.headers["access-control-allow-methods"]).toContain("GET");
    expect(response.body).toEqual({});
  });

  it("rejects wildcard origins at startup", () => {
    expect(() => createApp({ trustedOrigins: ["*"] })).toThrow(/wildcard/i);
  });
});

describe("API error responses", () => {
  it("does not return AppError details, stacks or internal errors", async () => {
    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    const app = express();
    app.use(requestContext);
    app.get("/app-error", () => {
      throw new AppError(400, "bad_request", "Rejected", { apiKey: "do-not-leak" });
    });
    app.get("/internal-error", () => {
      throw new Error("database password=do-not-leak");
    });
    installErrorHandling(app);

    const appResponse = await request(app).get("/app-error");
    const internalResponse = await request(app).get("/internal-error");

    expect(appResponse.status).toBe(400);
    expect(appResponse.body).toEqual({
      success: false,
      error: { code: "bad_request", message: "Rejected" },
      request_id: expect.any(String),
    });
    expect(internalResponse.status).toBe(500);
    expect(internalResponse.body).toMatchObject({
      success: false,
      error: {
        code: "internal_error",
        message: "Internal server error",
      },
      request_id: expect.any(String),
    });
    expect(JSON.stringify(appResponse.body)).not.toContain("do-not-leak");
    expect(JSON.stringify(internalResponse.body)).not.toContain("do-not-leak");
    expect(JSON.stringify(errorSpy.mock.calls)).not.toContain("do-not-leak");
    errorSpy.mockRestore();
  });
});

describe("request validation", () => {
  it("reports nested field paths instead of collapsing them to the parent", async () => {
    const app = express();
    app.use(requestContext);
    app.use(express.json());
    app.post(
      "/validate",
      validateBody(
        z.object({ address: z.object({ country: z.string().trim().length(2) }) }),
      ),
      (_req, res) => {
        res.json({ ok: true });
      },
    );
    installErrorHandling(app);

    const response = await request(app)
      .post("/validate")
      .send({ address: { country: "Nigeria" } });

    expect(response.status).toBe(422);
    expect(response.body.error.details.fieldErrors).toEqual({
      "address.country": [expect.stringContaining("exactly 2 character(s)")],
    });
  });
});

describe("structured logging", () => {
  it("redacts credentials from strings, nested keys and errors", () => {
    const output = JSON.stringify(
      redactForLog({
        authorization: "Bearer super-secret-token",
        nested: {
          databaseUrl: "postgresql://user:hunter2@db.example.com/payrail",
          safe: "value",
        },
        message: "Call https://user:hunter2@db.example.com/payrail with Bearer super-secret-token",
        error: Object.assign(new Error("secret error message"), { code: "DB_ERROR" }),
      }),
    );

    expect(output).not.toContain("super-secret-token");
    expect(output).not.toContain("hunter2");
    expect(output).not.toContain("secret error message");
    expect(output).toContain("[REDACTED]");
    expect(output).toContain("Bearer [REDACTED]");
    expect(output).toContain('"code":"DB_ERROR"');
  });

  it("emits one JSON line and never logs raw error messages", () => {
    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});

    logStructured("error", "api_error", {
      requestId: "request-1",
      error: new Error("token=abcdef123456"),
    });

    expect(errorSpy).toHaveBeenCalledTimes(1);
    const line = errorSpy.mock.calls[0]?.[0] as string;
    expect(line).not.toContain("abcdef123456");
    expect(JSON.parse(line)).toMatchObject({
      level: "error",
      event: "api_error",
      requestId: "request-1",
    });
    errorSpy.mockRestore();
  });

  it("logs safe driver diagnostics for unexpected 500s", () => {
    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    const cause = Object.assign(new Error("connect failed"), {
      code: "ECONNREFUSED",
      errno: -111,
      syscall: "connect",
    });
    const error = Object.assign(
      new Error("db failure email=user@example.com token=abcdef123456"),
      { code: "28P01", detail: "email=user@example.com", cause },
    );

    logApiError(
      { requestId: "req-500", method: "POST", path: "/api/v1/businesses" } as never,
      error,
    );

    const line = errorSpy.mock.calls[0]?.[0] as string;
    const parsed = JSON.parse(line) as {
      code: string;
      diagnosis: Array<Record<string, unknown>>;
    };
    expect(parsed.code).toBe("internal_error");
    expect(parsed.diagnosis).toEqual([
      expect.objectContaining({ name: "Error", code: "28P01" }),
      expect.objectContaining({ name: "Error", code: "ECONNREFUSED", syscall: "connect" }),
    ]);
    expect(parsed.diagnosis[0]?.stackFrames).toEqual(
      expect.arrayContaining([expect.stringMatching(/api\.test\.ts/)]),
    );
    expect(line).not.toContain("abcdef123456");
    expect(line).not.toContain("user@example.com");
    expect(line).not.toContain("connect failed");
    errorSpy.mockRestore();
  });

  it("includes redacted messages and stacks only when details are enabled", () => {
    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    const error = new Error(
      "failed token=abcdef123456 at postgresql://user:hunter2@db.example.com/payrail",
    );

    logApiError(
      { requestId: "req-detail", method: "POST", path: "/api/v1/businesses" } as never,
      error,
      { includeDetails: true },
    );

    const line = errorSpy.mock.calls[0]?.[0] as string;
    const parsed = JSON.parse(line) as { diagnosis: { message: string; stack: string } };
    expect(parsed.diagnosis.message).toContain("token=[REDACTED]");
    expect(parsed.diagnosis.message).not.toContain("abcdef123456");
    expect(parsed.diagnosis.message).not.toContain("hunter2");
    expect(parsed.diagnosis.stack).toContain("Error:");
    expect(line).not.toContain("abcdef123456");
    expect(line).not.toContain("hunter2");
    errorSpy.mockRestore();
  });
});
