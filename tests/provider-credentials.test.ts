import {
  DecryptCommand,
  GenerateDataKeyCommand,
  type KMSClient,
} from "@aws-sdk/client-kms";
import type {
  EncryptedProviderCredentials,
  ProviderCredentialContext,
} from "@payrail/provider-credentials";
import { createProviderCredentialEncryptor } from "@payrail/provider-credentials/encrypt";
import { createProviderCredentialDecryptor } from "@payrail/provider-credentials/decrypt";
import { randomBytes } from "node:crypto";
import { describe, expect, it } from "vitest";

const KEY_ID = "alias/payrail-provider-credentials-dev";
const SECRET_KEY = "sk_test_SUPERSECRET_KMS_VALUE";
const WEBHOOK_SECRET = "whsec_SUPERSECRET_WEBHOOK";

const context: ProviderCredentialContext = {
  businessId: "01JBUSINESS0000000000001",
  connectionId: "01JCONNECTION0000000000001",
  provider: "paystack",
};

interface KmsCall {
  command: string;
  input: Record<string, unknown>;
}

function createFakeKmsClient(requiredContext?: ProviderCredentialContext): {
  client: KMSClient;
  calls: KmsCall[];
} {
  const dataKey = randomBytes(32);
  const wrappedKey = Buffer.from("wrapped-kms-data-key");
  const calls: KmsCall[] = [];
  const client = {
    async send(command: unknown) {
      const typed = command as { constructor: { name: string }; input: Record<string, unknown> };
      calls.push({ command: typed.constructor.name, input: typed.input });

      if (command instanceof GenerateDataKeyCommand) {
        return { Plaintext: dataKey, CiphertextBlob: wrappedKey };
      }
      if (command instanceof DecryptCommand) {
        const sent = typed.input.CiphertextBlob;
        if (!Buffer.isBuffer(sent) || !sent.equals(wrappedKey)) {
          throw new Error("Unexpected encrypted data key");
        }
        if (requiredContext) {
          const sentContext = typed.input.EncryptionContext as ProviderCredentialContext;
          for (const key of ["businessId", "connectionId", "provider"] as const) {
            if (sentContext?.[key] !== requiredContext[key]) {
              throw new Error("KMS encryption context mismatch");
            }
          }
        }
        return { Plaintext: dataKey };
      }
      throw new Error(`Unexpected KMS command: ${typed.constructor.name}`);
    },
  } as unknown as KMSClient;

  return { client, calls };
}

describe("provider credential envelope", () => {
  it("uses GenerateDataKey with the mandatory encryption context and stores no plaintext", async () => {
    const { client, calls } = createFakeKmsClient();
    const encryptor = createProviderCredentialEncryptor(client, KEY_ID);

    const envelope = await encryptor.encrypt(
      { secretKey: SECRET_KEY, webhookSecret: WEBHOOK_SECRET },
      context,
    );

    expect(calls).toHaveLength(1);
    expect(calls[0]).toMatchObject({
      command: "GenerateDataKeyCommand",
      input: {
        KeyId: KEY_ID,
        KeySpec: "AES_256",
        EncryptionContext: context,
      },
    });
    expect(envelope.version).toBe(1);
    expect(envelope.keyId).toBe(KEY_ID);
    expect(JSON.stringify(envelope)).not.toContain("SUPERSECRET");
    expect(JSON.stringify(envelope)).not.toContain("sk_test_");
  });

  it("decrypts only through Decrypt with the same context", async () => {
    const { client, calls } = createFakeKmsClient();
    const encryptor = createProviderCredentialEncryptor(client, KEY_ID);
    const decryptor = createProviderCredentialDecryptor(client);
    const envelope = await encryptor.encrypt(
      { secretKey: SECRET_KEY, webhookSecret: WEBHOOK_SECRET },
      context,
    );

    await expect(decryptor.decrypt(envelope, context)).resolves.toEqual({
      secretKey: SECRET_KEY,
      webhookSecret: WEBHOOK_SECRET,
    });
    expect(calls.map((call) => call.command)).toEqual([
      "GenerateDataKeyCommand",
      "DecryptCommand",
    ]);
    expect(calls[1]?.input.EncryptionContext).toEqual(context);
    expect(calls[1]?.input.KeyId).toBe(KEY_ID);
  });

  it("reads credentials encrypted before a webhook secret was added", async () => {
    const { client } = createFakeKmsClient();
    const encryptor = createProviderCredentialEncryptor(client, KEY_ID);
    const decryptor = createProviderCredentialDecryptor(client);
    const envelope = await encryptor.encrypt({ secretKey: SECRET_KEY }, context);

    await expect(decryptor.decrypt(envelope, context)).resolves.toEqual({
      secretKey: SECRET_KEY,
    });
  });

  it("rejects decryption under a different business, connection or provider context", async () => {
    const { client } = createFakeKmsClient(context);
    const encryptor = createProviderCredentialEncryptor(client, KEY_ID);
    const decryptor = createProviderCredentialDecryptor(client);
    const envelope = await encryptor.encrypt({ secretKey: SECRET_KEY }, context);

    await expect(
      decryptor.decrypt(envelope, { ...context, businessId: "01JOTHER000000000000000001" }),
    ).rejects.toThrow("KMS encryption context mismatch");
    await expect(
      decryptor.decrypt(envelope, { ...context, connectionId: "01JOTHER000000000000000002" }),
    ).rejects.toThrow("KMS encryption context mismatch");
    await expect(
      decryptor.decrypt(envelope, { ...context, provider: "flutterwave" }),
    ).rejects.toThrow("KMS encryption context mismatch");
  });

  it("rejects tampered ciphertext and incomplete contexts", async () => {
    const { client } = createFakeKmsClient();
    const encryptor = createProviderCredentialEncryptor(client, KEY_ID);
    const decryptor = createProviderCredentialDecryptor(client);
    const envelope = await encryptor.encrypt({ secretKey: SECRET_KEY }, context);

    await expect(
      encryptor.encrypt({ secretKey: SECRET_KEY }, { ...context, provider: "" }),
    ).rejects.toThrow("Invalid KMS encryption context");

    const parts = envelope.ciphertext.split(".");
    parts[2] = Buffer.from("tampered").toString("base64url");
    const tampered: EncryptedProviderCredentials = { ...envelope, ciphertext: parts.join(".") };
    await expect(decryptor.decrypt(tampered, context)).rejects.toThrow(
      "Stored credentials could not be authenticated",
    );
  });

  it("never accepts an empty key id", () => {
    const { client } = createFakeKmsClient();
    expect(() => createProviderCredentialEncryptor(client, "  ")).toThrow(
      "A KMS key id is required",
    );
  });
});
