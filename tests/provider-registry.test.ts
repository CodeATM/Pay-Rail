import {
  createFlutterwaveAdapter,
  createPaystackAdapter,
  createProviderRegistry,
  PROVIDER_NAMES,
  ProviderValidationError,
  type FlutterwaveFetch,
  type FlutterwaveHttpResponseLike,
  type PaystackFetch,
  type PaystackHttpResponseLike,
  type ValidateProviderCredentialsInput,
} from "@payrail/providers";
import { describe, expect, it, vi } from "vitest";

const SECRET = "sk_test_SUPERSECRET_REGISTRY_VALUE";
const FLW_TEST_SECRET = "FLWSECK_TEST-SUPERSECRET_REGISTRY_VALUE";
const FLW_LIVE_SECRET = "FLWSECK-SUPERSECRET_REGISTRY_VALUE";

function response(status: number, payload: unknown): PaystackHttpResponseLike {
  return {
    status,
    ok: status >= 200 && status < 300,
    json: async () => payload,
  };
}

function flutterwaveResponse(status: number, payload: unknown): FlutterwaveHttpResponseLike {
  return {
    status,
    ok: status >= 200 && status < 300,
    json: async () => payload,
  };
}

function input(
  provider: "paystack" | "flutterwave" = "paystack",
  environment: "test" | "live" = "test",
  secretKey = provider === "paystack" ? SECRET : FLW_TEST_SECRET,
): ValidateProviderCredentialsInput {
  return {
    provider,
    environment,
    credentials: { secretKey },
  };
}

describe("provider registry", () => {
  it("enables Paystack and Flutterwave credentials only", () => {
    const registry = createProviderRegistry({
      paystackFetch: vi.fn(),
      flutterwaveFetch: vi.fn(),
    });

    expect(registry.list().map((definition) => definition.name)).toEqual([...PROVIDER_NAMES]);
    expect(registry.get("paystack")?.status).toBe("available");
    expect(registry.get("flutterwave")?.status).toBe("available");
    expect(registry.getAdapter("paystack")).toBeDefined();
    expect(registry.getAdapter("flutterwave")).toBeDefined();

    for (const name of ["remita", "bachs"] as const) {
      expect(registry.get(name)?.status).toBe("registry_only");
      expect(registry.get(name)?.supportsConnectionValidation).toBe(false);
      expect(registry.getAdapter(name)).toBeUndefined();
    }
  });

  it("advertises Flutterwave's API key and webhook secret hash", () => {
    const registry = createProviderRegistry({
      paystackFetch: vi.fn(),
      flutterwaveFetch: vi.fn(),
    });

    expect(
      registry.get("flutterwave")?.credentialFields.map((field) => field.key),
    ).toEqual(["secretKey", "webhookSecret"]);
    expect(
      registry.get("paystack")?.credentialFields.map((field) => field.key),
    ).toEqual(["secretKey", "webhookSecret"]);
  });

  it("advertises inbound webhook support without claiming payment APIs", () => {
    const registry = createProviderRegistry({
      paystackFetch: vi.fn(),
      flutterwaveFetch: vi.fn(),
    });

    for (const name of ["paystack", "flutterwave"] as const) {
      expect(registry.get(name)?.supportsWebhooks).toBe(true);
      expect(registry.get(name)?.description.toLowerCase()).not.toContain("payment api");
      const adapter = registry.getAdapter(name);
      expect(adapter?.verifyWebhookSignature).toBeTypeOf("function");
      expect(adapter?.extractWebhookIdentity).toBeTypeOf("function");
      expect(adapter?.normalizeEvent).toBeTypeOf("function");
    }
  });

  it("rejects registry-only providers through the adapter surface", () => {
    const registry = createProviderRegistry({
      paystackFetch: vi.fn(),
      flutterwaveFetch: vi.fn(),
    });

    for (const name of ["remita", "bachs"] as const) {
      expect(registry.getAdapter(name)).toBeUndefined();
    }
  });
});

describe("Paystack adapter", () => {
  it("requires a key matching the connection environment", async () => {
    const fetchImpl: PaystackFetch = vi.fn(async () => response(200, { status: true, data: [] }));
    const adapter = createPaystackAdapter(fetchImpl);

    await expect(adapter.validateCredentials(input("paystack", "test"))).resolves.toMatchObject({
      valid: true,
    });
    await expect(
      adapter.validateCredentials(input("paystack", "live")),
    ).resolves.toMatchObject({ valid: false });
    expect(fetchImpl).toHaveBeenCalledTimes(1);
  });

  it("uses the scoped bank lookup with the secret key only in the outbound header", async () => {
    const fetchImpl: PaystackFetch = vi.fn(async () => response(200, { status: true, data: [] }));
    const adapter = createPaystackAdapter(fetchImpl);

    await expect(adapter.validateCredentials(input("paystack"))).resolves.toEqual({ valid: true });
    expect(fetchImpl).toHaveBeenCalledWith("https://api.paystack.co/bank?perPage=1&country=nigeria", {
      headers: {
        Authorization: `Bearer ${SECRET}`,
        "Content-Type": "application/json",
      },
      signal: expect.any(AbortSignal),
    });
  });

  it("returns a safe rejection without echoing the credential", async () => {
    const fetchImpl: PaystackFetch = vi.fn(async () => response(401, {}));
    const adapter = createPaystackAdapter(fetchImpl);

    const result = await adapter.validateCredentials(input("paystack"));
    expect(result.valid).toBe(false);
    expect(result.reason).not.toContain(SECRET);
  });

  it("classifies transport failures as provider unavailability without echoing the credential", async () => {
    const fetchImpl: PaystackFetch = vi.fn(async () => {
      throw new Error(`network failure while sending ${SECRET}`);
    });
    const adapter = createPaystackAdapter(fetchImpl);

    const error = await adapter.validateCredentials(input("paystack")).catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(ProviderValidationError);
    expect((error as ProviderValidationError).failure).toBe("provider_unavailable");
    expect((error as Error).message).not.toContain(SECRET);
  });

  it("classifies timeouts separately from invalid credentials", async () => {
    const fetchImpl: PaystackFetch = vi.fn(async () => {
      const error = new Error("timed out");
      error.name = "TimeoutError";
      throw error;
    });
    const adapter = createPaystackAdapter(fetchImpl);

    const error = await adapter.validateCredentials(input("paystack")).catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(ProviderValidationError);
    expect((error as ProviderValidationError).failure).toBe("provider_timeout");
    expect((error as Error).message).toContain("timed out");
    expect((error as Error).message).not.toContain(SECRET);
  });

  it("classifies non-OK provider responses as availability failures", async () => {
    const fetchImpl: PaystackFetch = vi.fn(async () => response(500, {}));
    const adapter = createPaystackAdapter(fetchImpl);

    const error = await adapter.validateCredentials(input("paystack")).catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(ProviderValidationError);
    expect((error as ProviderValidationError).failure).toBe("provider_unavailable");
    expect((error as ProviderValidationError).status).toBe(500);
  });
});

describe("Flutterwave adapter", () => {
  const banksPayload = {
    status: "success",
    message: "Banks fetched successfully",
    data: [{ id: 132, code: "560", name: "Page MFBank" }],
  };

  it("uses the documented bank-list request with the secret key only in the header", async () => {
    const fetchImpl: FlutterwaveFetch = vi.fn(async () =>
      flutterwaveResponse(200, banksPayload),
    );
    const adapter = createFlutterwaveAdapter(fetchImpl);

    await expect(
      adapter.validateCredentials(input("flutterwave", "test", FLW_TEST_SECRET)),
    ).resolves.toEqual({ valid: true });
    expect(fetchImpl).toHaveBeenCalledWith("https://api.flutterwave.com/v3/banks/NG", {
      headers: {
        Authorization: `Bearer ${FLW_TEST_SECRET}`,
        "Content-Type": "application/json",
      },
      signal: expect.any(AbortSignal),
    });
  });

  it("requires a key matching the connection environment before calling Flutterwave", async () => {
    const fetchImpl: FlutterwaveFetch = vi.fn(async () =>
      flutterwaveResponse(200, banksPayload),
    );
    const adapter = createFlutterwaveAdapter(fetchImpl);

    await expect(
      adapter.validateCredentials(input("flutterwave", "live", FLW_TEST_SECRET)),
    ).resolves.toMatchObject({ valid: false, reason: "Flutterwave secret key must be a live key" });
    await expect(
      adapter.validateCredentials(input("flutterwave", "test", FLW_LIVE_SECRET)),
    ).resolves.toMatchObject({ valid: false, reason: "Flutterwave secret key must be a test key" });
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it("returns a safe rejection for authentication failures without echoing the secret", async () => {
    const fetchImpl: FlutterwaveFetch = vi.fn(async () =>
      flutterwaveResponse(401, { status: "error", message: "Authorization required" }),
    );
    const adapter = createFlutterwaveAdapter(fetchImpl);

    const result = await adapter.validateCredentials(
      input("flutterwave", "test", FLW_TEST_SECRET),
    );
    expect(result).toEqual({ valid: false, reason: "Flutterwave rejected the secret key" });
    expect(JSON.stringify(result)).not.toContain(FLW_TEST_SECRET);
  });

  it("classifies provider outages separately from invalid credentials", async () => {
    const fetchImpl: FlutterwaveFetch = vi.fn(async () =>
      flutterwaveResponse(500, { status: "error", message: "Application error" }),
    );
    const adapter = createFlutterwaveAdapter(fetchImpl);

    const error = await adapter
      .validateCredentials(input("flutterwave", "test", FLW_TEST_SECRET))
      .catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(ProviderValidationError);
    expect((error as ProviderValidationError).failure).toBe("provider_unavailable");
    expect((error as ProviderValidationError).status).toBe(500);
    expect((error as Error).message).toBe("Flutterwave credential validation is unavailable");
  });

  it("classifies network failures without leaking the credential", async () => {
    const fetchImpl: FlutterwaveFetch = vi.fn(async () => {
      throw new Error(`socket failed for ${FLW_TEST_SECRET}`);
    });
    const adapter = createFlutterwaveAdapter(fetchImpl);

    const error = await adapter
      .validateCredentials(input("flutterwave", "test", FLW_TEST_SECRET))
      .catch((caught: unknown) => caught);
    expect((error as ProviderValidationError).failure).toBe("provider_unavailable");
    expect((error as Error).message).toBe("Flutterwave credential validation could not be reached");
    expect((error as Error).message).not.toContain(FLW_TEST_SECRET);
  });

  it("classifies timeouts separately from invalid credentials", async () => {
    const fetchImpl: FlutterwaveFetch = vi.fn(async () => {
      const error = new Error("timed out");
      error.name = "TimeoutError";
      throw error;
    });
    const adapter = createFlutterwaveAdapter(fetchImpl);

    const error = await adapter
      .validateCredentials(input("flutterwave", "test", FLW_TEST_SECRET))
      .catch((caught: unknown) => caught);
    expect((error as ProviderValidationError).failure).toBe("provider_timeout");
    expect((error as Error).message).toBe("Flutterwave credential validation timed out");
    expect((error as Error).message).not.toContain(FLW_TEST_SECRET);
  });

  it("classifies malformed responses as provider unavailability, not invalid credentials", async () => {
    const fetchImpl: FlutterwaveFetch = vi.fn(async () =>
      flutterwaveResponse(200, { status: "success", data: "not-an-array" }),
    );
    const adapter = createFlutterwaveAdapter(fetchImpl);

    const error = await adapter
      .validateCredentials(input("flutterwave", "test", FLW_TEST_SECRET))
      .catch((caught: unknown) => caught);
    expect((error as ProviderValidationError).failure).toBe("provider_unavailable");
    expect((error as Error).message).toBe("Flutterwave returned an unrecognized validation response");
    expect((error as Error).message).not.toContain(FLW_TEST_SECRET);
  });
});
