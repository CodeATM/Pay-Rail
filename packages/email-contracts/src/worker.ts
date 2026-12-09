import { render } from "@react-email/render";
import type { SQSBatchResponse, SQSEvent, SQSRecord } from "aws-lambda";
import * as React from "react";
import { Resend } from "resend";
import type {
  EmailEventBody,
  EmailTemplateType,
  IEmailEventBody,
} from "./index";
import {
  emailEventBodySchema,
  formatEmailSubjectForTestMode,
  shouldShowEmailTestMode,
} from "./index";

export type EmailSenderCategory = "account" | "business" | "security" | "notifications";

export interface EmailWorkerConfig {
  resendKey: string;
  appBaseUrl?: string;
  stageName: string;
  nodeEnv: string;
  senderFrom: Record<EmailSenderCategory, string>;
}

export interface SendEmailRequest {
  from: string;
  to: string | string[];
  subject: string;
  html: string;
  text?: string;
  idempotencyKey?: string;
}

export interface SendEmailResult {
  providerMessageId: string | null;
}

export interface EmailProvider {
  send(request: SendEmailRequest): Promise<SendEmailResult>;
}

export class TransientEmailError extends Error {
  constructor(message: string, cause?: unknown) {
    super(message);
    this.name = "TransientEmailError";
    (this as Error & { cause?: unknown }).cause = cause;
  }
}

export class PermanentEmailError extends Error {
  constructor(message: string, cause?: unknown) {
    super(message);
    this.name = "PermanentEmailError";
    (this as Error & { cause?: unknown }).cause = cause;
  }
}

export const EMAIL_SENDER_CATEGORY: Record<EmailTemplateType, EmailSenderCategory> = {
  "auth.email_verification": "account",
  "auth.password_reset": "security",
  "auth.login_notification": "security",
  "auth.security_notification": "security",
  "business.registration_confirmation": "business",
  "business.member_invitation": "account",
};

const DEFAULT_SENDERS: Record<EmailSenderCategory, string> = {
  account: "PayRail <account@payrail.com>",
  business: "PayRail <business@payrail.com>",
  security: "PayRail <security@payrail.com>",
  notifications: "PayRail <notifications@payrail.com>",
};

let cachedConfig: EmailWorkerConfig | undefined;
let cacheKey = "";

function configKey(source: NodeJS.ProcessEnv): string {
  return [
    source.RESEND_API_KEY,
    source.RESEND_KEY,
    source.APP_BASE_URL,
    source.STAGE_NAME,
    source.SST_STAGE,
    source.NODE_ENV,
    source.EMAIL_FROM,
  ].join("|");
}

function optionalValue(value: string | undefined): string | undefined {
  const trimmed = value?.trim();
  return trimmed ? trimmed : undefined;
}

/** Lazy config keeps the provider key out of module import time. */
export function getEmailWorkerConfig(
  source: NodeJS.ProcessEnv = process.env,
): EmailWorkerConfig {
  const key = configKey(source);
  if (cachedConfig && cacheKey === key) return cachedConfig;

  const override = optionalValue(source.EMAIL_FROM);
  const senders = { ...DEFAULT_SENDERS };
  if (override) {
    for (const category of Object.keys(senders) as EmailSenderCategory[]) {
      senders[category] = override;
    }
  }

  cachedConfig = {
    resendKey:
      optionalValue(source.RESEND_API_KEY) ??
      optionalValue(source.RESEND_KEY) ??
      "re_test_mock_key",
    appBaseUrl: optionalValue(source.APP_BASE_URL),
    stageName: optionalValue(source.STAGE_NAME) ?? optionalValue(source.SST_STAGE) ?? "dev",
    nodeEnv: optionalValue(source.NODE_ENV) ?? "development",
    senderFrom: senders,
  };
  cacheKey = key;
  return cachedConfig;
}

export function resetEmailWorkerConfigForTests(): void {
  cachedConfig = undefined;
  cacheKey = "";
}

function isTransientResendError(error: unknown): boolean {
  if (!error || typeof error !== "object") return false;
  const status =
    (error as { statusCode?: number }).statusCode ?? (error as { status?: number }).status;
  if (status === 429) return true;
  if (typeof status === "number" && status >= 500) return true;
  const name = (error as { name?: string }).name ?? "";
  return /rate|timeout|network|fetch|tempor/i.test(name);
}

export function createResendProvider(apiKey: string): EmailProvider {
  const resend = new Resend(apiKey);
  return {
    async send(request): Promise<SendEmailResult> {
      try {
        const result = await resend.emails.send(
          {
            from: request.from,
            to: request.to,
            subject: request.subject,
            html: request.html,
            ...(request.text ? { text: request.text } : {}),
          },
          request.idempotencyKey
            ? { idempotencyKey: request.idempotencyKey }
            : undefined,
        );

        if ((result as { error?: unknown }).error) {
          const err = (result as { error: { message?: string } }).error;
          const message = err?.message ?? "resend_send_failed";
          if (/rate|limit|timeout|tempor/i.test(message)) {
            throw new TransientEmailError(message, err);
          }
          throw new PermanentEmailError(message, err);
        }

        const data = (result as { data?: { id?: string | null } }).data;
        return { providerMessageId: data?.id ?? null };
      } catch (error) {
        if (error instanceof TransientEmailError || error instanceof PermanentEmailError) {
          throw error;
        }
        if (isTransientResendError(error)) {
          throw new TransientEmailError("Transient email provider error", error);
        }
        throw new PermanentEmailError("Email provider error", error);
      }
    },
  };
}

export const MAX_SEND_ATTEMPTS = 3;
export const SEND_BACKOFF_MS = [1_000, 2_000] as const;

export interface EmailWorkerDeps {
  provider?: EmailProvider;
  config?: EmailWorkerConfig;
  sleep?: (milliseconds: number) => Promise<void>;
}

function defaultSleep(milliseconds: number): Promise<void> {
  return new Promise((resolve) => {
    setTimeout(resolve, milliseconds);
  });
}

export async function sendEmailWithRetry(
  provider: EmailProvider,
  request: SendEmailRequest,
  deps: EmailWorkerDeps = {},
): Promise<void> {
  let lastError: unknown;

  for (let attempt = 1; attempt <= MAX_SEND_ATTEMPTS; attempt += 1) {
    try {
      await provider.send(request);
      return;
    } catch (error) {
      lastError = error;
      if (error instanceof PermanentEmailError) throw error;
      if (attempt < MAX_SEND_ATTEMPTS) {
        await (deps.sleep ?? defaultSleep)(SEND_BACKOFF_MS[attempt - 1] ?? 0);
      }
    }
  }

  throw new TransientEmailError("Email provider retries exhausted", lastError);
}

interface PreparedTemplate {
  element: React.ReactElement;
  subject: string;
}

type TemplateLoader = (
  event: EmailEventBody,
  stageName: string,
  showTestMode: boolean,
) => Promise<PreparedTemplate>;

const loaders: { [K in EmailTemplateType]: TemplateLoader } = {
  "auth.email_verification": async (event, stageName, showTestMode) => {
    const module = await import("./templates");
    const data = (event as IEmailEventBody<"auth.email_verification">).data;
    return {
      element: React.createElement(module.EmailVerificationTemplate, {
        ...data,
        stageName,
        showTestMode,
      }),
      subject: module.renderEmailVerificationSubject(),
    };
  },
  "auth.password_reset": async (event, stageName, showTestMode) => {
    const module = await import("./templates");
    const data = (event as IEmailEventBody<"auth.password_reset">).data;
    return {
      element: React.createElement(module.PasswordResetTemplate, {
        ...data,
        stageName,
        showTestMode,
      }),
      subject: module.renderPasswordResetSubject(),
    };
  },
  "business.registration_confirmation": async (event, stageName, showTestMode) => {
    const module = await import("./templates");
    const data = (event as IEmailEventBody<"business.registration_confirmation">).data;
    return {
      element: React.createElement(module.BusinessRegistrationConfirmationTemplate, {
        ...data,
        stageName,
        showTestMode,
      }),
      subject: module.renderBusinessRegistrationConfirmationSubject(data),
    };
  },
  "business.member_invitation": async (event, stageName, showTestMode) => {
    const module = await import("./templates");
    const data = (event as IEmailEventBody<"business.member_invitation">).data;
    return {
      element: React.createElement(module.MemberInvitationTemplate, {
        ...data,
        stageName,
        showTestMode,
      }),
      subject: module.renderMemberInvitationSubject(data),
    };
  },
  "auth.login_notification": async (event, stageName, showTestMode) => {
    const module = await import("./templates");
    const data = (event as IEmailEventBody<"auth.login_notification">).data;
    return {
      element: React.createElement(module.LoginNotificationTemplate, {
        ...data,
        stageName,
        showTestMode,
      }),
      subject: module.renderLoginNotificationSubject(),
    };
  },
  "auth.security_notification": async (event, stageName, showTestMode) => {
    const module = await import("./templates");
    const data = (event as IEmailEventBody<"auth.security_notification">).data;
    return {
      element: React.createElement(module.SecurityNotificationTemplate, {
        ...data,
        stageName,
        showTestMode,
      }),
      subject: module.renderSecurityNotificationSubject(data),
    };
  },
};

export interface RenderedEmailEvent {
  from: string;
  to: string[];
  subject: string;
  html: string;
  text: string;
  eventId: string;
  templateType: EmailTemplateType;
}

export async function renderEmailEvent(
  event: EmailEventBody,
  config: EmailWorkerConfig = getEmailWorkerConfig(),
): Promise<RenderedEmailEvent> {
  const showTestMode = shouldShowEmailTestMode(event.liveMode, {
    NODE_ENV: config.nodeEnv,
  });
  const prepared = await loaders[event.templateType](event, config.stageName, showTestMode);
  const html = await render(prepared.element);
  const text = await render(prepared.element, { plainText: true });
  const subject = formatEmailSubjectForTestMode(
    event.subject?.trim() || prepared.subject,
    event.liveMode,
    { NODE_ENV: config.nodeEnv },
  );

  return {
    from: config.senderFrom[EMAIL_SENDER_CATEGORY[event.templateType]],
    to: event.recipients.map((recipient) => recipient.email),
    subject,
    html,
    text,
    eventId: event.eventId,
    templateType: event.templateType,
  };
}

function parseRecord(record: SQSRecord) {
  try {
    const parsed = emailEventBodySchema.safeParse(JSON.parse(record.body) as unknown);
    return parsed.success ? parsed.data : undefined;
  } catch {
    return undefined;
  }
}

async function processParsedRecord(
  body: ReturnType<typeof parseRecord>,
  deps: EmailWorkerDeps,
): Promise<void> {
  if (!body) {
    console.warn("email_invalid_sqs_payload_dropped");
    return;
  }

  const config = deps.config ?? getEmailWorkerConfig();
  const rendered = await renderEmailEvent(body, config);
  const provider = deps.provider ?? createResendProvider(config.resendKey);

  try {
    await sendEmailWithRetry(
      provider,
      {
        from: rendered.from,
        to: rendered.to,
        subject: rendered.subject,
        html: rendered.html,
        text: rendered.text,
        idempotencyKey: rendered.eventId,
      },
      deps,
    );
    console.info(
      "email_sent",
      JSON.stringify({
        event_id: rendered.eventId,
        template_type: rendered.templateType,
        recipient_count: rendered.to.length,
      }),
    );
  } catch (error) {
    if (error instanceof PermanentEmailError) {
      console.error(
        "email_permanent_failure_dropped",
        JSON.stringify({ event_id: rendered.eventId, message: error.message }),
      );
      return;
    }
    throw error;
  }
}

export async function processEmailRecord(
  record: SQSRecord,
  deps: EmailWorkerDeps = {},
): Promise<void> {
  await processParsedRecord(parseRecord(record), deps);
}

export async function handleEmailQueueEvent(
  event: SQSEvent,
  deps: EmailWorkerDeps = {},
): Promise<SQSBatchResponse> {
  const failures: SQSBatchResponse["batchItemFailures"] = [];

  for (const record of event.Records ?? []) {
    try {
      await processEmailRecord(record, deps);
    } catch (error) {
      console.error(
        "email_transient_failure_requeued",
        JSON.stringify({
          message_id: record.messageId,
          message: error instanceof Error ? error.message : "unknown_error",
        }),
      );
      failures.push({ itemIdentifier: record.messageId });
    }
  }

  return { batchItemFailures: failures };
}
