import {
  Body,
  Container,
  Head,
  Hr,
  Html,
  Preview,
  Section,
  Text,
} from "@react-email/components";
import * as React from "react";
import type {
  IBusinessRegistrationConfirmationData,
  IEmailVerificationData,
  ILoginNotificationData,
  IMemberInvitationData,
  IPasswordResetData,
  ISecurityNotificationData,
} from "./index";

interface TemplateChromeProps {
  stageName?: string;
  showTestMode?: boolean;
}

export const body: React.CSSProperties = {
  backgroundColor: "#f4f6f8",
  fontFamily:
    "-apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, Helvetica, Arial, sans-serif",
  margin: 0,
  padding: "24px 0",
};

export const container: React.CSSProperties = {
  backgroundColor: "#ffffff",
  border: "1px solid #e5e7eb",
  borderRadius: "8px",
  margin: "0 auto",
  maxWidth: "560px",
  padding: 0,
};

export const header: React.CSSProperties = {
  backgroundColor: "#0f172a",
  borderRadius: "8px 8px 0 0",
  padding: "20px 24px",
};

export const brand: React.CSSProperties = {
  color: "#ffffff",
  fontSize: "20px",
  fontWeight: 700,
  margin: 0,
};

export const content: React.CSSProperties = { padding: "24px" };

export const titleStyle: React.CSSProperties = {
  color: "#111827",
  fontSize: "22px",
  fontWeight: 700,
  lineHeight: "30px",
  margin: "0 0 16px",
};

export const paragraph: React.CSSProperties = {
  color: "#374151",
  fontSize: "15px",
  lineHeight: "24px",
  margin: "0 0 14px",
};

export const muted: React.CSSProperties = {
  color: "#6b7280",
  fontSize: "13px",
  lineHeight: "20px",
  margin: "0 0 12px",
};

export const codeBox: React.CSSProperties = {
  backgroundColor: "#f3f4f6",
  borderRadius: "6px",
  color: "#111827",
  fontSize: "16px",
  fontWeight: 600,
  letterSpacing: "0.5px",
  margin: "0 0 16px",
  padding: "12px 14px",
  wordBreak: "break-all",
};

export const hr: React.CSSProperties = { borderColor: "#e5e7eb", margin: 0 };

export const footer: React.CSSProperties = { padding: "16px 24px 20px" };

export const footerText: React.CSSProperties = {
  color: "#6b7280",
  fontSize: "12px",
  lineHeight: "18px",
  margin: "0 0 6px",
};

const testModeSection: React.CSSProperties = {
  backgroundColor: "#fff7ed",
  border: "1px solid #fed7aa",
  borderRadius: "6px",
  marginBottom: "16px",
  padding: "10px 12px",
};

const testModeText: React.CSSProperties = {
  color: "#9a3412",
  fontSize: "12px",
  lineHeight: "18px",
  margin: 0,
};

export interface EmailLayoutProps extends TemplateChromeProps {
  preview: string;
  title: string;
  children: React.ReactNode;
}

export function EmailLayout({
  preview,
  title,
  children,
  stageName,
  showTestMode,
}: EmailLayoutProps) {
  return (
    <Html lang="en">
      <Head />
      <Preview>{preview}</Preview>
      <Body style={body}>
        <Container style={container}>
          <Section style={header}>
            <Text style={brand}>PayRail</Text>
          </Section>
          <Section style={content}>
            <Text style={titleStyle}>{title}</Text>
            {showTestMode ? (
              <Section style={testModeSection}>
                <Text style={testModeText}>
                  [TEST MODE] This email was sent by the {stageName ?? "dev"} PayRail
                  environment.
                </Text>
              </Section>
            ) : null}
            {children}
          </Section>
          <Hr style={hr} />
          <Section style={footer}>
            <Text style={footerText}>
              You received this email because of activity related to your PayRail account.
            </Text>
            <Text style={footerText}>© {new Date().getUTCFullYear()} PayRail</Text>
          </Section>
        </Container>
      </Body>
    </Html>
  );
}

function greeting(firstName?: string | null): string {
  return firstName?.trim() ? `Hi ${firstName.trim()},` : "Hi,";
}

export type EmailVerificationProps = IEmailVerificationData & TemplateChromeProps;

export function EmailVerificationTemplate(props: EmailVerificationProps) {
  return (
    <EmailLayout
      preview="Verify your PayRail email address"
      title="Verify your email address"
      stageName={props.stageName}
      showTestMode={props.showTestMode}
    >
      <Text style={paragraph}>{greeting(props.firstName)}</Text>
      <Text style={paragraph}>
        Please confirm your email address to continue setting up your PayRail account.
        Use the verification code below in the PayRail verification flow.
      </Text>
      <Section>
        <Text style={codeBox}>{props.verificationToken}</Text>
      </Section>
      <Text style={muted}>
        This code is time-limited. If you did not request this, you can safely ignore
        this email.
      </Text>
    </EmailLayout>
  );
}

export function renderEmailVerificationSubject(): string {
  return "Verify your PayRail email";
}

export type PasswordResetProps = IPasswordResetData & TemplateChromeProps;

export function PasswordResetTemplate(props: PasswordResetProps) {
  return (
    <EmailLayout
      preview="Reset your PayRail password"
      title="Reset your password"
      stageName={props.stageName}
      showTestMode={props.showTestMode}
    >
      <Text style={paragraph}>{greeting(props.firstName)}</Text>
      <Text style={paragraph}>
        A password reset was requested for your PayRail account. Use the reset code
        below to choose a new password.
      </Text>
      <Section>
        <Text style={codeBox}>{props.resetToken}</Text>
      </Section>
      <Text style={muted}>
        This code is time-limited. If you did not request a password reset, you can
        ignore this email and review your account security.
      </Text>
    </EmailLayout>
  );
}

export function renderPasswordResetSubject(): string {
  return "Reset your PayRail password";
}

export type BusinessRegistrationConfirmationProps =
  IBusinessRegistrationConfirmationData & TemplateChromeProps;

export function BusinessRegistrationConfirmationTemplate(
  props: BusinessRegistrationConfirmationProps,
) {
  return (
    <EmailLayout
      preview="Your PayRail business has been created"
      title="Business registration confirmed"
      stageName={props.stageName}
      showTestMode={props.showTestMode}
    >
      <Text style={paragraph}>Hi,</Text>
      <Text style={paragraph}>
        Your business <strong>{props.businessName}</strong> has been successfully created in
        PayRail.
      </Text>
      <Text style={paragraph}>
        Environment: <strong>{props.environment ?? "sandbox"}</strong>
        <br />
        Status: <strong>{props.status ?? "active"}</strong>
        {props.businessEmail ? (
          <>
            <br />
            Business email: <strong>{props.businessEmail}</strong>
          </>
        ) : null}
      </Text>
      <Text style={muted}>
        You can continue configuring your business settings and integrations from your
        dashboard.
      </Text>
    </EmailLayout>
  );
}

export function renderBusinessRegistrationConfirmationSubject(
  props: BusinessRegistrationConfirmationProps,
): string {
  return `Business created: ${props.businessName}`;
}

export type MemberInvitationProps = IMemberInvitationData & TemplateChromeProps;

export function MemberInvitationTemplate(props: MemberInvitationProps) {
  return (
    <EmailLayout
      preview="You have been invited to join a PayRail business"
      title="Business invitation"
      stageName={props.stageName}
      showTestMode={props.showTestMode}
    >
      <Text style={paragraph}>Hi,</Text>
      <Text style={paragraph}>
        {props.inviterName ? `${props.inviterName} invited you to join ` : "You were invited to join "}
        <strong>{props.businessName}</strong> on PayRail as <strong>{props.role}</strong>.
      </Text>
      {props.invitationUrl ? (
        <Text style={paragraph}>
          <a href={props.invitationUrl}>Accept your invitation</a>
        </Text>
      ) : null}
      <Text style={codeBox}>{props.token}</Text>
      {props.expiresAt ? (
        <Text style={muted}>This invitation expires at {props.expiresAt}.</Text>
      ) : null}
    </EmailLayout>
  );
}

export function renderMemberInvitationSubject(props: MemberInvitationProps): string {
  return `Join ${props.businessName} on PayRail`;
}

function summarizeAgent(userAgent?: string | null): string | null {
  if (!userAgent) return null;
  const trimmed = userAgent.trim();
  if (!trimmed) return null;
  return trimmed.length > 120 ? `${trimmed.slice(0, 117)}...` : trimmed;
}

export type LoginNotificationProps = ILoginNotificationData & TemplateChromeProps;

export function LoginNotificationTemplate(props: LoginNotificationProps) {
  const agent = summarizeAgent(props.userAgent);
  return (
    <EmailLayout
      preview="New login to your PayRail account"
      title="New login detected"
      stageName={props.stageName}
      showTestMode={props.showTestMode}
    >
      <Text style={paragraph}>Hi,</Text>
      <Text style={paragraph}>We noticed a new login to your PayRail account.</Text>
      <Text style={paragraph}>
        Time: <strong>{props.occurredAt ?? "Recently"}</strong>
        {props.ipAddress ? (
          <>
            <br />
            IP address: <strong>{props.ipAddress}</strong>
          </>
        ) : null}
        {props.location ? (
          <>
            <br />
            Location: <strong>{props.location}</strong>
          </>
        ) : null}
        {agent ? (
          <>
            <br />
            Device: <strong>{agent}</strong>
          </>
        ) : null}
      </Text>
      <Text style={muted}>
        If this was you, no action is needed. If you do not recognize this activity,
        secure your account immediately.
      </Text>
    </EmailLayout>
  );
}

export function renderLoginNotificationSubject(): string {
  return "New login to your PayRail account";
}

export type SecurityNotificationProps = ISecurityNotificationData & TemplateChromeProps;

export function SecurityNotificationTemplate(props: SecurityNotificationProps) {
  return (
    <EmailLayout
      preview={props.title ?? "Security notification from PayRail"}
      title={props.title ?? "Security notification"}
      stageName={props.stageName}
      showTestMode={props.showTestMode}
    >
      <Text style={paragraph}>Hi,</Text>
      <Text style={paragraph}>{props.message}</Text>
      {props.occurredAt ? (
        <Text style={paragraph}>
          Time: <strong>{props.occurredAt}</strong>
        </Text>
      ) : null}
      <Text style={muted}>
        If this activity looks unfamiliar, please review your account and take appropriate
        security action.
      </Text>
    </EmailLayout>
  );
}

export function renderSecurityNotificationSubject(
  props: SecurityNotificationProps,
): string {
  return props.title?.trim() ? props.title.trim() : "Security notification from PayRail";
}
