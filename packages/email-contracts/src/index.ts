import { createPublicId } from "@payrail/shared";
import { z } from "zod";

export * from "./publisher";

export const EMAIL_TEMPLATE_TYPES = [
  "auth.email_verification",
  "auth.password_reset",
  "business.registration_confirmation",
  "business.member_invitation",
  "auth.login_notification",
  "auth.security_notification",
] as const;

export type EmailTemplateType = (typeof EMAIL_TEMPLATE_TYPES)[number];

/** File names used by the local preview CLI. */
export const EMAIL_TEMPLATE_NAMES = [
  "email-verification",
  "password-reset",
  "business-registration-confirmation",
  "member-invitation",
  "login-notification",
  "security-notification",
] as const;

export type EmailTemplateName = (typeof EMAIL_TEMPLATE_NAMES)[number];

export function templateFileNameForEvent(
  eventType: EmailTemplateType,
): EmailTemplateName {
  switch (eventType) {
    case "auth.email_verification":
      return "email-verification";
    case "auth.password_reset":
      return "password-reset";
    case "business.registration_confirmation":
      return "business-registration-confirmation";
    case "business.member_invitation":
      return "member-invitation";
    case "auth.login_notification":
      return "login-notification";
    case "auth.security_notification":
      return "security-notification";
  }
}

export interface EmailRecipientDetails {
  email: string;
  firstName?: string | null;
  lastName?: string | null;
}

export type EmailRecipient = string | EmailRecipientDetails;

export interface IEmailVerificationData {
  /** Seven-character uppercase alphanumeric verification code. */
  verificationToken: string;
  verificationUrl?: string;
  firstName?: string | null;
}

export interface IPasswordResetData {
  /** Seven-character uppercase alphanumeric reset code. */
  resetToken: string;
  resetUrl?: string;
  firstName?: string | null;
}

export interface IBusinessRegistrationConfirmationData {
  businessName: string;
  businessEmail?: string;
  environment?: string;
  status?: string;
}

export interface IMemberInvitationData {
  /** Raw single-use invitation token. Never persisted outside this message. */
  token: string;
  businessName: string;
  inviterName?: string | null;
  role: "owner" | "admin" | "member";
  expiresAt?: string;
  invitationUrl?: string;
}

export interface ILoginNotificationData {
  occurredAt?: string;
  ipAddress?: string | null;
  userAgent?: string | null;
  location?: string | null;
}

export interface ISecurityNotificationData {
  title?: string;
  message: string;
  occurredAt?: string;
}

export interface IEmailDataByType {
  "auth.email_verification": IEmailVerificationData;
  "auth.password_reset": IPasswordResetData;
  "business.registration_confirmation": IBusinessRegistrationConfirmationData;
  "business.member_invitation": IMemberInvitationData;
  "auth.login_notification": ILoginNotificationData;
  "auth.security_notification": ISecurityNotificationData;
}

export interface IEmailEventBody<TType extends EmailTemplateType = EmailTemplateType> {
  version: 1;
  eventId: string;
  templateType: TType;
  recipients: EmailRecipientDetails[];
  data: IEmailDataByType[TType];
  liveMode: boolean;
  subject?: string;
}

export interface SendEmailTemplateOptions {
  eventId?: string;
  liveMode?: boolean;
  subject?: string;
}

const emailAddress = z.string().trim().min(1).max(320).email();
const optionalName = z
  .string()
  .trim()
  .max(120)
  .nullish()
  .transform((value) => (value && value.length > 0 ? value : null));
const optionalShortText = z.string().trim().max(500).nullish();
const optionalUrl = z.string().trim().url().max(2048).optional();
const optionalIsoDate = z.string().trim().max(64).optional();

const normalizedRecipientSchema = z
  .union([
    emailAddress.transform((email) => ({ email: email.toLowerCase() })),
    z
      .object({
        email: emailAddress,
        firstName: optionalName,
        lastName: optionalName,
      })
      .strict(),
  ])
  .transform((recipient): EmailRecipientDetails => {
    const details = recipient as EmailRecipientDetails;
    return {
      email: recipient.email.toLowerCase(),
      ...(details.firstName ? { firstName: details.firstName } : {}),
      ...(details.lastName ? { lastName: details.lastName } : {}),
    };
  });

const verificationCodeSchema = z
  .string()
  .trim()
  .regex(/^[A-Z0-9]{7}$/, "Must be a 7-character alphanumeric code");

const emailVerificationDataSchema = z
  .object({
    verificationToken: verificationCodeSchema,
    verificationUrl: optionalUrl,
    firstName: optionalName,
  })
  .strict();

const passwordResetDataSchema = z
  .object({
    resetToken: verificationCodeSchema,
    resetUrl: optionalUrl,
    firstName: optionalName,
  })
  .strict();

const businessRegistrationConfirmationDataSchema = z
  .object({
    businessName: z.string().trim().min(1).max(200),
    businessEmail: emailAddress.optional(),
    environment: z.string().trim().max(64).optional(),
    status: z.string().trim().max(64).optional(),
  })
  .strict();

const memberInvitationDataSchema = z
  .object({
    token: z.string().trim().regex(/^[A-Za-z0-9_-]{40,}$/, "Invalid invitation token"),
    businessName: z.string().trim().min(1).max(200),
    inviterName: optionalShortText,
    role: z.enum(["owner", "admin", "member"]),
    expiresAt: optionalIsoDate,
    invitationUrl: optionalUrl,
  })
  .strict();

const loginNotificationDataSchema = z
  .object({
    occurredAt: optionalIsoDate,
    ipAddress: optionalShortText,
    userAgent: optionalShortText,
    location: optionalShortText,
  })
  .strict();

const securityNotificationDataSchema = z
  .object({
    title: z.string().trim().max(200).optional(),
    message: z.string().trim().min(1).max(2000),
    occurredAt: optionalIsoDate,
  })
  .strict();

const eventBaseSchema = z.object({
  version: z.literal(1),
  eventId: z.string().regex(/^[A-Z0-9]{7}$/),
  recipients: z.array(normalizedRecipientSchema).min(1).max(100),
  liveMode: z.boolean(),
  subject: z.string().trim().min(1).max(200).optional(),
});

function eventSchema<TTemplate extends EmailTemplateType>(
  templateType: TTemplate,
  data: z.ZodTypeAny,
) {
  return eventBaseSchema.extend({
    templateType: z.literal(templateType),
    data,
  });
}

export const emailEventBodySchema = z.discriminatedUnion("templateType", [
  eventSchema("auth.email_verification", emailVerificationDataSchema),
  eventSchema("auth.password_reset", passwordResetDataSchema),
  eventSchema("business.registration_confirmation", businessRegistrationConfirmationDataSchema),
  eventSchema("business.member_invitation", memberInvitationDataSchema),
  eventSchema("auth.login_notification", loginNotificationDataSchema),
  eventSchema("auth.security_notification", securityNotificationDataSchema),
]);

export type EmailEventBody = z.infer<typeof emailEventBodySchema>;

function buildEmailEvent(
  templateType: EmailTemplateType,
  recipients: readonly EmailRecipient[],
  data: IEmailDataByType[EmailTemplateType],
  options: SendEmailTemplateOptions = {},
): IEmailEventBody {
  const candidate = {
    version: 1 as const,
    eventId: options.eventId ?? createPublicId(),
    templateType,
    recipients,
    data,
    liveMode: options.liveMode ?? false,
    ...(options.subject ? { subject: options.subject } : {}),
  };

  return emailEventBodySchema.parse(candidate) as IEmailEventBody;
}

/** Factory for dynamically selected template types (preview tooling and tests). */
export function SendEmailTemplateForType(
  templateType: EmailTemplateType,
  recipients: readonly EmailRecipient[],
  data: IEmailDataByType[EmailTemplateType],
  options?: SendEmailTemplateOptions,
): IEmailEventBody {
  return buildEmailEvent(templateType, recipients, data, options);
}

/**
 * Typed factory used by every producer. The returned object is the complete SQS
 * message body: the notification worker needs no database lookup to render it.
 */
export function SendEmailTemplate(
  templateType: "auth.email_verification",
  recipients: readonly EmailRecipient[],
  data: IEmailVerificationData,
  options?: SendEmailTemplateOptions,
): IEmailEventBody<"auth.email_verification">;
export function SendEmailTemplate(
  templateType: "auth.password_reset",
  recipients: readonly EmailRecipient[],
  data: IPasswordResetData,
  options?: SendEmailTemplateOptions,
): IEmailEventBody<"auth.password_reset">;
export function SendEmailTemplate(
  templateType: "business.registration_confirmation",
  recipients: readonly EmailRecipient[],
  data: IBusinessRegistrationConfirmationData,
  options?: SendEmailTemplateOptions,
): IEmailEventBody<"business.registration_confirmation">;
export function SendEmailTemplate(
  templateType: "business.member_invitation",
  recipients: readonly EmailRecipient[],
  data: IMemberInvitationData,
  options?: SendEmailTemplateOptions,
): IEmailEventBody<"business.member_invitation">;
export function SendEmailTemplate(
  templateType: "auth.login_notification",
  recipients: readonly EmailRecipient[],
  data: ILoginNotificationData,
  options?: SendEmailTemplateOptions,
): IEmailEventBody<"auth.login_notification">;
export function SendEmailTemplate(
  templateType: "auth.security_notification",
  recipients: readonly EmailRecipient[],
  data: ISecurityNotificationData,
  options?: SendEmailTemplateOptions,
): IEmailEventBody<"auth.security_notification">;
export function SendEmailTemplate(
  templateType: EmailTemplateType,
  recipients: readonly EmailRecipient[],
  data: IEmailDataByType[EmailTemplateType],
  options?: SendEmailTemplateOptions,
): IEmailEventBody {
  return buildEmailEvent(templateType, recipients, data, options);
}

export function isDevEmailEnvironment(
  source: NodeJS.ProcessEnv = process.env,
): boolean {
  const nodeEnv = (source.NODE_ENV ?? "development").trim().toLowerCase();
  return nodeEnv !== "production";
}

export function shouldShowEmailTestMode(
  liveMode: boolean,
  source: NodeJS.ProcessEnv = process.env,
): boolean {
  return !liveMode || isDevEmailEnvironment(source);
}

export function formatEmailSubjectForTestMode(
  subject: string,
  liveMode: boolean,
  source: NodeJS.ProcessEnv = process.env,
): string {
  return shouldShowEmailTestMode(liveMode, source) ? `[TEST MODE] ${subject}` : subject;
}
