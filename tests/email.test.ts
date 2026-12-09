import type { SQSClient } from "@aws-sdk/client-sqs";
import type { SQSEvent, SQSRecord } from "aws-lambda";
import {
  createSqsEmailPublisher,
  EMAIL_TEMPLATE_TYPES,
  type EmailEventBody,
  formatEmailSubjectForTestMode,
  SendEmailTemplate,
  SendEmailTemplateForType,
  emailEventBodySchema,
  isDevEmailEnvironment,
  shouldShowEmailTestMode,
} from "@payrail/email-contracts";
import {
  handleEmailQueueEvent,
  MAX_SEND_ATTEMPTS,
  PermanentEmailError,
  renderEmailEvent,
  SEND_BACKOFF_MS,
  TransientEmailError,
  type EmailProvider,
  type EmailWorkerConfig,
  type SendEmailRequest,
} from "@payrail/email-contracts/worker";
import { describe, expect, it, vi } from "vitest";

const config: EmailWorkerConfig = {
  resendKey: "re_test_key",
  appBaseUrl: "https://app.payrail.test",
  stageName: "test",
  nodeEnv: "test",
  senderFrom: {
    account: "PayRail <account@payrail.test>",
    business: "PayRail <business@payrail.test>",
    security: "PayRail <security@payrail.test>",
    notifications: "PayRail <notifications@payrail.test>",
  },
};

function sqsRecord(body: unknown, messageId = "message-1"): SQSRecord {
  return {
    messageId,
    receiptHandle: "receipt-1",
    body: typeof body === "string" ? body : JSON.stringify(body),
    attributes: {},
    messageAttributes: {},
    md5OfBody: "md5",
    eventSource: "aws:sqs",
    eventSourceARN: "arn:aws:sqs:eu-north-1:123:EmailProcessingQueue-test",
    awsRegion: "eu-north-1",
  };
}

function sqsEvent(records: SQSRecord[]): SQSEvent {
  return { Records: records };
}

function recordingProvider(sent: SendEmailRequest[]): EmailProvider {
  return {
    async send(request) {
      sent.push(request);
      return { providerMessageId: "provider-message-id" };
    },
  };
}

const sampleData = {
  "auth.email_verification": {
    verificationToken: "VERIFY1",
    firstName: "Ada",
  },
  "auth.password_reset": {
    resetToken: "RESET01",
    firstName: "Ada",
  },
  "business.registration_confirmation": {
    businessName: "Acme Payments",
    businessEmail: "ops@acme.example",
    environment: "sandbox",
    status: "active",
  },
  "business.member_invitation": {
    token: "invitation-token-with-at-least-forty-characters",
    businessName: "Acme Payments",
    inviterName: "Ada Lovelace",
    role: "admin",
    expiresAt: "2026-01-08T00:00:00.000Z",
    invitationUrl: "https://app.payrail.test/invitations?token=invitation-token",
  },
  "auth.login_notification": {
    occurredAt: "2026-01-01T00:00:00.000Z",
    ipAddress: "203.0.113.10",
    userAgent: "PayRail Web/1.0",
  },
  "auth.security_notification": {
    title: "Security settings changed",
    message: "MFA settings were updated.",
    occurredAt: "2026-01-01T00:00:00.000Z",
  },
} as const;

function eventForType(type: (typeof EMAIL_TEMPLATE_TYPES)[number]): EmailEventBody {
  return SendEmailTemplateForType(
    type,
    ["User@Example.com"],
    sampleData[type],
    { eventId: "EVT0001", liveMode: false },
  );
}

describe("typed email contracts", () => {
  it("validates and normalizes complete typed email events", () => {
    const event = SendEmailTemplate(
      "auth.password_reset",
      [" User@Example.com ", { email: "Second@Example.com", firstName: " Grace " }],
      { resetToken: "RESET01", firstName: "Ada" },
      { eventId: "CONTRAC", liveMode: true, subject: "Reset your password" },
    );

    expect(event.version).toBe(1);
    expect(event.eventId).toBe("CONTRAC");
    expect(event.templateType).toBe("auth.password_reset");
    expect(event.recipients).toEqual([
      { email: "user@example.com" },
      { email: "second@example.com", firstName: "Grace" },
    ]);
    expect(event.liveMode).toBe(true);
    expect(emailEventBodySchema.safeParse(event).success).toBe(true);
  });

  it("rejects malformed typed data", () => {
    expect(() =>
      SendEmailTemplate("auth.password_reset", ["user@example.com"], {} as never),
    ).toThrow();
  });
});

describe("test mode helpers", () => {
  it("detects non-production environments", () => {
    expect(isDevEmailEnvironment({ NODE_ENV: "development" })).toBe(true);
    expect(isDevEmailEnvironment({ NODE_ENV: "production" })).toBe(false);
    expect(shouldShowEmailTestMode(false, { NODE_ENV: "production" })).toBe(true);
    expect(shouldShowEmailTestMode(true, { NODE_ENV: "production" })).toBe(false);
  });

  it("prefixes subjects when test mode applies", () => {
    expect(
      formatEmailSubjectForTestMode("Reset password", true, {
        NODE_ENV: "production",
      }),
    ).toBe("Reset password");
    expect(
      formatEmailSubjectForTestMode("Reset password", true, { NODE_ENV: "test" }),
    ).toBe("[TEST MODE] Reset password");
  });
});

describe("notification worker", () => {
  it("dynamically renders a password reset event and sends it via the provider", async () => {
    const sent: SendEmailRequest[] = [];
    const event = SendEmailTemplate(
      "auth.password_reset",
      ["user@example.com"],
      { resetToken: "RESET01", firstName: "Ada" },
      { eventId: "RESET01", liveMode: false, subject: "Reset password" },
    );

    const response = await handleEmailQueueEvent(sqsEvent([sqsRecord(event)]), {
      config,
      provider: recordingProvider(sent),
    });

    expect(response.batchItemFailures).toEqual([]);
    expect(sent).toHaveLength(1);
    expect(sent[0]?.subject).toBe("[TEST MODE] Reset password");
    expect(sent[0]?.to).toEqual(["user@example.com"]);
    expect(sent[0]?.from).toBe("PayRail <security@payrail.test>");
    expect(sent[0]?.idempotencyKey).toBe("RESET01");
    expect(sent[0]?.html).toContain("RESET01");
    expect(sent[0]?.text).toContain("RESET01");
  });

  it("does not add test mode markers for a live production event", async () => {
    const sent: SendEmailRequest[] = [];
    const event = SendEmailTemplate(
      "auth.email_verification",
      ["user@example.com"],
      { verificationToken: "VERIFY1", firstName: "Ada" },
      { eventId: "VERIFY1", liveMode: true, subject: "Verify email" },
    );
    const liveConfig = { ...config, nodeEnv: "production" };

    const rendered = await renderEmailEvent(event, liveConfig);
    await handleEmailQueueEvent(sqsEvent([sqsRecord(event)]), {
      config: liveConfig,
      provider: recordingProvider(sent),
    });

    expect(rendered.subject).toBe("Verify email");
    expect(rendered.html).not.toContain("[TEST MODE]");
    expect(sent[0]?.subject).toBe("Verify email");
  });

  it("uses the category sender and renders every registered template", async () => {
    const sent: SendEmailRequest[] = [];
    const provider = recordingProvider(sent);
    const records = EMAIL_TEMPLATE_TYPES.map((type, index) =>
      sqsRecord(eventForType(type), `message-${index}`),
    );

    const response = await handleEmailQueueEvent(sqsEvent(records), {
      config,
      provider,
    });

    expect(response.batchItemFailures).toEqual([]);
    expect(sent).toHaveLength(EMAIL_TEMPLATE_TYPES.length);
    expect(sent[0]?.from).toBe("PayRail <account@payrail.test>");
    expect(sent[1]?.from).toBe("PayRail <security@payrail.test>");
    expect(sent[2]?.from).toBe("PayRail <business@payrail.test>");
    expect(sent[0]?.html).toContain("PayRail");
    expect(sent[1]?.html).toContain("RESET01");
  });

  it("retries transient failures with backoff and succeeds", async () => {
    let attempts = 0;
    const provider: EmailProvider = {
      async send() {
        attempts += 1;
        if (attempts < 3) throw new TransientEmailError("rate limited");
        return { providerMessageId: "sent" };
      },
    };
    const sleep = vi.fn(async () => undefined);

    await handleEmailQueueEvent(
      sqsEvent([sqsRecord(eventForType("auth.email_verification"))]),
      { config, provider, sleep },
    );

    expect(attempts).toBe(3);
    expect(sleep.mock.calls.map((call) => call[0])).toEqual([...SEND_BACKOFF_MS]);
    expect(MAX_SEND_ATTEMPTS).toBe(3);
  });

  it("drops permanent provider failures without requeueing", async () => {
    const provider: EmailProvider = {
      async send() {
        throw new PermanentEmailError("invalid recipient");
      },
    };

    const response = await handleEmailQueueEvent(
      sqsEvent([sqsRecord(eventForType("auth.email_verification"))]),
      { config, provider, sleep: async () => undefined },
    );

    expect(response.batchItemFailures).toEqual([]);
  });

  it("returns failed message ids after retries are exhausted", async () => {
    let attempts = 0;
    const provider: EmailProvider = {
      async send() {
        attempts += 1;
        throw new TransientEmailError("network down");
      },
    };

    const response = await handleEmailQueueEvent(
      sqsEvent([
        sqsRecord(eventForType("auth.email_verification"), "message-a"),
        sqsRecord(eventForType("auth.password_reset"), "message-b"),
      ]),
      { config, provider, sleep: async () => undefined },
    );

    expect(attempts).toBe(MAX_SEND_ATTEMPTS * 2);
    expect(response.batchItemFailures).toEqual([
      { itemIdentifier: "message-a" },
      { itemIdentifier: "message-b" },
    ]);
  });

  it("drops invalid payloads and keeps valid records in the batch", async () => {
    const sent: SendEmailRequest[] = [];
    const response = await handleEmailQueueEvent(
      sqsEvent([
        sqsRecord("not json", "bad-json"),
        sqsRecord({ templateType: "unknown" }, "bad-type"),
        sqsRecord(eventForType("auth.login_notification"), "good"),
      ]),
      { config, provider: recordingProvider(sent) },
    );

    expect(response.batchItemFailures).toEqual([]);
    expect(sent).toHaveLength(1);
  });
});

describe("SQS email publisher", () => {
  it("publishes the complete event body to the configured queue", async () => {
    const send = vi.fn(async () => ({}));
    const client = { send } as unknown as SQSClient;
    const publisher = createSqsEmailPublisher(
      "https://sqs.example.com/queue",
      client,
    );
    const event = eventForType("auth.email_verification");

    await publisher.publish(event);

    expect(send).toHaveBeenCalledOnce();
    const command = send.mock.calls[0]?.[0] as {
      input: { QueueUrl: string; MessageBody: string };
    };
    expect(command.input.QueueUrl).toBe("https://sqs.example.com/queue");
    expect(JSON.parse(command.input.MessageBody)).toEqual(event);
  });
});
