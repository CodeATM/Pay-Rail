import request from "supertest";
import { describe, expect, it } from "vitest";
import { createApp } from "../apps/api/src/app";

describe("API documentation (Scalar/OpenAPI)", () => {
  const app = createApp();

  it("serves the OpenAPI document at /api/v1/openapi.json", async () => {
    const response = await request(app).get("/api/v1/openapi.json");

    expect(response.status).toBe(200);
    expect(response.headers["content-type"]).toMatch(/application\/json/);
    expect(response.headers["x-request-id"]).toBeTruthy();
    expect(response.body).toMatchObject({
      openapi: "3.1.0",
      info: { title: "PayRail API" },
    });
    expect(response.body.paths?.["/health"]?.get?.operationId).toBe("getV1Health");
    expect(response.body.paths?.["/auth/login"]).toBeDefined();
    expect(response.body.paths?.["/auth/refresh"]).toBeDefined();
    expect(response.body.paths?.["/auth/password-reset/request"]).toBeDefined();
    expect(response.body.paths?.["/auth/password-reset/confirm"]).toBeDefined();
    expect(response.body.paths?.["/businesses"]).toBeDefined();
    expect(response.body.paths?.["/businesses/{businessPublicId}/providers"]).toBeDefined();
    expect(
      response.body.paths?.["/businesses/{businessPublicId}/providers/connections"],
    ).toBeDefined();
    expect(
      response.body.paths?.[
        "/businesses/{businessPublicId}/providers/connections/{connectionPublicId}/validate"
      ]?.post?.responses?.["200"],
    ).toBeDefined();
    expect(
      response.body.paths?.[
        "/businesses/{businessPublicId}/providers/connections/{connectionPublicId}/rotate"
      ],
    ).toBeDefined();
    expect(response.body.components?.schemas?.ProviderConnection).toBeDefined();
    expect(
      response.body.components?.schemas?.ProviderCredentialValidationResult?.properties?.outcome?.enum,
    ).toContain("credential_decryption_failed");
    expect(response.body.components?.schemas?.ProviderCredentialValues?.properties?.secretKey?.writeOnly).toBe(true);
    expect(
      response.body.components?.schemas?.RegisterSuccessResponse?.allOf?.[1]?.properties?.data?.required,
    ).toContain("csrf_token");
  });

  it("documents Milestone 2 tenants, memberships, and company API keys", async () => {
    const response = await request(app).get("/api/v1/openapi.json");
    const paths = response.body.paths ?? {};
    const schemas = response.body.components?.schemas ?? {};

    for (const path of [
      "/auth/invitations/accept",
      "/businesses/{businessPublicId}/audit",
      "/businesses/{businessPublicId}/members",
      "/businesses/{businessPublicId}/members/{userPublicId}",
      "/businesses/{businessPublicId}/members/{userPublicId}/transfer-ownership",
      "/businesses/{businessPublicId}/api-keys",
      "/businesses/{businessPublicId}/api-keys/{apiKeyPublicId}/revoke",
      "/businesses/{businessPublicId}/api-keys/{apiKeyPublicId}/rotate",
      "/platform/businesses/{businessPublicId}/status",
    ]) {
      expect(paths[path], `missing OpenAPI path ${path}`).toBeDefined();
    }

    expect(response.body.components?.securitySchemes?.companyApiKey?.scheme).toBe("bearer");
    expect(paths["/auth/login"]?.post?.description).toContain("businessPublicId");
    expect(schemas.LoginRequest?.properties?.businessPublicId).toBeDefined();
    expect(schemas.BusinessStatus?.enum).toEqual(["pending", "active", "suspended", "rejected"]);
    expect(schemas.BusinessRole?.enum).toEqual(["owner", "admin", "member"]);
    expect(schemas.Business?.required).not.toContain("kyb_status");
    expect(Object.keys(paths).some((path) => path.toLowerCase().includes("kyb"))).toBe(false);
    expect(JSON.stringify(response.body).toLowerCase()).not.toContain("kyb");
    expect(schemas.TenantAuditEvent?.required).toContain("resource_public_id");
    expect(schemas.ApiKeySecret?.properties?.token?.writeOnly).toBe(true);
    expect(
      paths["/businesses/{businessPublicId}/api-keys"]?.post?.responses?.["201"],
    ).toBeDefined();
    expect(paths["/platform/businesses/{businessPublicId}/status"]?.patch?.responses?.["403"]).toBeDefined();
  });

  it("documents provider credential access policy", async () => {
    const response = await request(app).get("/api/v1/openapi.json");
    const paths = response.body.paths ?? {};
    const providerOperations: Array<[string, "get" | "post" | "delete"]> = [
      ["/businesses/{businessPublicId}/providers", "get"],
      ["/businesses/{businessPublicId}/providers/connections", "get"],
      ["/businesses/{businessPublicId}/providers/connections", "post"],
      ["/businesses/{businessPublicId}/providers/connections/{connectionPublicId}", "get"],
      ["/businesses/{businessPublicId}/providers/connections/{connectionPublicId}", "delete"],
      ["/businesses/{businessPublicId}/providers/connections/{connectionPublicId}/validate", "post"],
      ["/businesses/{businessPublicId}/providers/connections/{connectionPublicId}/rotate", "post"],
    ];

    for (const [path, method] of providerOperations) {
      const operation = paths[path]?.[method];
      expect(operation?.description).toContain("owner or admin");
      expect(operation?.description).toContain("API keys");
      expect(JSON.stringify(operation?.security)).not.toContain("companyApiKey");
    }

    expect(
      paths["/businesses/{businessPublicId}/providers/connections/{connectionPublicId}"]?.delete?.description,
    ).toContain("hard delete");
    expect(response.body.components?.securitySchemes?.companyApiKey?.description).toContain(
      "provider-credential endpoints",
    );
  });

  it("documents generated webhook URLs and public provider webhook ingress", async () => {
    const response = await request(app).get("/api/v1/openapi.json");
    const paths = response.body.paths ?? {};
    const schemas = response.body.components?.schemas ?? {};

    for (const path of [
      "/webhooks/paystack/{environment}/{publicId}",
      "/webhooks/flutterwave/{environment}/{publicId}",
    ]) {
      const pathItem = paths[path];
      const operation = pathItem?.post;
      expect(operation, `missing OpenAPI path ${path}`).toBeDefined();
      expect(pathItem?.servers?.[0]?.url).toBe("/");
      expect(operation?.security).toBeUndefined();
      expect(operation?.description).toContain("No dashboard session, CSRF token or API key");
    }

    expect(schemas.ProviderConnection?.required).toContain("webhookUrl");
    expect(schemas.WebhookAcceptedResponse?.properties?.data?.required).toContain("duplicate");
  });

  it("serves the Scalar API reference UI at /api/v1/docs", async () => {
    const response = await request(app).get("/api/v1/docs");

    expect(response.status).toBe(200);
    expect(response.headers["content-type"]).toMatch(/text\/html/);
    expect(response.text).toContain("Scalar");
  });

  it("serves docs before JSON body parsing", async () => {
    const response = await request(app)
      .post("/api/v1/docs")
      .set("content-type", "application/json")
      .send("{broken");

    expect(response.status).not.toBe(400);
  });
});
