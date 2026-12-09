import type { Env } from "@payrail/config";
import { BUSINESS_ENVIRONMENTS } from "@payrail/config";
import { PROVIDER_ENVIRONMENTS, PROVIDER_NAMES } from "@payrail/providers";

export interface OpenApiSpecOptions {
  env?: Pick<Env, "NODE_ENV">;
}

export function createOpenApiSpec(options: OpenApiSpecOptions = {}): Record<string, unknown> {
  const environment = options.env?.NODE_ENV ?? "development";
  const errorResponse = { $ref: "#/components/schemas/ErrorResponse" };
  const webhookPath = (provider: "paystack" | "flutterwave") => ({
    servers: [{ url: "/", description: "Public provider webhook ingress" }],
    post: {
      tags: ["Provider Webhooks"],
      summary: `Accept ${provider} webhook`,
      description:
        `Public ${provider} callback. No dashboard session, CSRF token or API key is used. ` +
        "The connection is resolved from the URL public ID and must match the provider and environment. " +
        "Raw bytes are verified before JSON parsing; invalid routes and signatures receive a generic 401. " +
        `The expected signature header is ${provider === "paystack" ? "Paystack-Signature when a signing secret is stored, otherwise x-paystack-signature" : "flutterwave-signature when present, otherwise verif-hash"}.`,
      operationId: `${provider}Webhook`,
      parameters: [
        {
          name: "environment",
          in: "path",
          required: true,
          schema: { type: "string", enum: [...PROVIDER_ENVIRONMENTS] },
        },
        {
          name: "publicId",
          in: "path",
          required: true,
          schema: { $ref: "#/components/schemas/PublicId" },
        },
      ],
      requestBody: {
        required: true,
        description: "Exact provider JSON bytes. Whitespace and key order are preserved for signature verification.",
        content: { "application/json": { schema: { type: "object", additionalProperties: true } } },
      },
      responses: {
        "200": {
          description: "Authenticated event accepted or duplicate acknowledged after commit",
          content: { "application/json": { schema: { $ref: "#/components/schemas/WebhookAcceptedResponse" } } },
        },
        "400": { description: "Malformed JSON after signature verification", content: { "application/json": { schema: errorResponse } } },
        "401": { description: "Invalid routing, credentials or signature", content: { "application/json": { schema: errorResponse } } },
        "413": { description: "Body exceeds the 1 MB ingress limit", content: { "application/json": { schema: errorResponse } } },
        "500": { description: "Persistence or infrastructure failure", content: { "application/json": { schema: errorResponse } } },
      },
    },
  });

  return {
    openapi: "3.1.0",
    info: {
      title: "PayRail API",
      version: "1.0.0",
      description:
        "PayRail Phase 1 versioned API. All routes are served under /api/v1. " +
        "Authentication uses server-side PostgreSQL-backed sessions in secure HTTP-only cookies or PayRail-issued company API keys. " +
        "Cookie-authenticated state-changing requests require CSRF protection (double-submit cookie/header + session binding); API-key requests do not use cookies or CSRF. " +
        "Internal database keys are ULIDs and are never returned by the API. Public identifiers are seven-character alphanumeric strings. " +
        "Business creation is separate from registration and requires a verified user email. " +
        "New businesses start pending; write operations require an active business status. " +
        "Business roles are owner, admin and member. Platform administrator is a separate privilege and is required for business status changes.",
    },
    servers: [{ url: "/api/v1", description: "Versioned API" }],
    tags: [
      { name: "System", description: "Service health" },
      { name: "Auth", description: "Identity, sessions, invitations, and email verification" },
      { name: "Businesses", description: "Business onboarding and tenant-scoped access" },
      { name: "Members", description: "Tenant membership, invitations, and business roles" },
      { name: "API Keys", description: "PayRail-issued company API keys" },
      {
        name: "Providers",
        description:
          "Provider catalog and encrypted, tenant-scoped connection management. All operations require an active-business owner or admin user session; company API keys are not accepted for provider credentials.",
      },
      {
        name: "Provider Webhooks",
        description: "Public, signature-authenticated inbound provider callbacks.",
      },
      {
        name: "Platform",
        description: "Platform-administrator business lifecycle decisions",
      },
    ],
    paths: {
      "/health": {
        get: {
          tags: ["System"],
          summary: "Health check",
          operationId: "getV1Health",
          parameters: [{ $ref: "#/components/parameters/RequestId" }],
          responses: {
            "200": {
              description: "Service is reachable",
              content: { "application/json": { schema: { $ref: "#/components/schemas/HealthSuccessResponse" } } },
            },
            "500": { description: "Internal error", content: { "application/json": { schema: errorResponse } } },
          },
        },
      },
      "/auth/register": {
        post: {
          tags: ["Auth"],
          summary: "Register a user account",
          description:
            "Creates a user account and profile, starts email verification, and establishes an authenticated session. Business creation is not part of registration.",
          operationId: "register",
          requestBody: {
            required: true,
            content: { "application/json": { schema: { $ref: "#/components/schemas/RegisterRequest" } } },
          },
          responses: {
            "201": {
              description: "Registered; session cookies set",
              content: { "application/json": { schema: { $ref: "#/components/schemas/RegisterSuccessResponse" } } },
            },
            "400": { description: "Bad request", content: { "application/json": { schema: errorResponse } } },
            "409": { description: "Conflict", content: { "application/json": { schema: errorResponse } } },
            "422": { description: "Validation error", content: { "application/json": { schema: errorResponse } } },
            "429": { description: "Rate limited", content: { "application/json": { schema: errorResponse } } },
            "503": { description: "Database unavailable", content: { "application/json": { schema: errorResponse } } },
          },
        },
      },
      "/auth/login": {
        post: {
          tags: ["Auth"],
          summary: "Log in with email and password",
          description:
            "When the account belongs to multiple businesses, businessPublicId must be supplied to select the session tenant explicitly. A single membership is selected automatically; an unknown or non-member business ID is rejected.",
          operationId: "login",
          requestBody: {
            required: true,
            content: { "application/json": { schema: { $ref: "#/components/schemas/LoginRequest" } } },
          },
          responses: {
            "200": {
              description: "Authenticated; session cookies set",
              content: { "application/json": { schema: { $ref: "#/components/schemas/LoginSuccessResponse" } } },
            },
            "401": { description: "Invalid credentials", content: { "application/json": { schema: errorResponse } } },
            "422": { description: "Validation error", content: { "application/json": { schema: errorResponse } } },
            "429": { description: "Rate limited", content: { "application/json": { schema: errorResponse } } },
          },
        },
      },
      "/auth/logout": {
        post: {
          tags: ["Auth"],
          summary: "Log out current session",
          operationId: "logout",
          security: [{ cookieAuth: [], csrfToken: [] }],
          parameters: [{ $ref: "#/components/parameters/CsrfToken" }],
          responses: {
            "204": { description: "Session revoked and cookies cleared" },
            "401": { description: "Unauthenticated", content: { "application/json": { schema: errorResponse } } },
            "403": { description: "CSRF error", content: { "application/json": { schema: errorResponse } } },
          },
        },
      },
      "/auth/session": {
        get: {
          tags: ["Auth"],
          summary: "Get current authenticated session/user",
          operationId: "getSession",
          security: [{ cookieAuth: [] }],
          responses: {
            "200": {
              description: "Current session",
              content: { "application/json": { schema: { $ref: "#/components/schemas/SessionSuccessResponse" } } },
            },
            "401": { description: "Unauthenticated", content: { "application/json": { schema: errorResponse } } },
          },
        },
      },
      "/auth/email-verification/request": {
        post: {
          tags: ["Auth"],
          summary: "Request a verification email/code",
          operationId: "requestEmailVerification",
          security: [{ cookieAuth: [], csrfToken: [] }],
          parameters: [{ $ref: "#/components/parameters/CsrfToken" }],
          responses: {
            "202": {
              description: "Accepted",
              content: { "application/json": { schema: { $ref: "#/components/schemas/MessageSuccessResponse" } } },
            },
            "401": { description: "Unauthenticated", content: { "application/json": { schema: errorResponse } } },
            "403": { description: "CSRF error", content: { "application/json": { schema: errorResponse } } },
          },
        },
      },
      "/auth/email-verification/confirm": {
        post: {
          tags: ["Auth"],
          summary: "Confirm a 7-character verification code",
          description:
            "The email address and code must both match the outstanding verification token. The code is single-use and time-limited.",
          operationId: "confirmEmailVerification",
          requestBody: {
            required: true,
            content: { "application/json": { schema: { $ref: "#/components/schemas/VerifyEmailRequest" } } },
          },
          responses: {
            "200": {
              description: "Email verified",
              content: { "application/json": { schema: { $ref: "#/components/schemas/MessageSuccessResponse" } } },
            },
            "422": { description: "Invalid or expired code", content: { "application/json": { schema: errorResponse } } },
          },
        },
      },
      "/auth/refresh": {
        post: {
          tags: ["Auth"],
          summary: "Rotate the current session",
          description:
            "Requires the session cookie and matching CSRF token/cookie. Issues a new session token and invalidates the previous session without extending the absolute session expiry.",
          operationId: "refreshSession",
          security: [{ cookieAuth: [], csrfToken: [] }],
          parameters: [{ $ref: "#/components/parameters/CsrfToken" }],
          responses: {
            "200": {
              description: "Rotated; new session cookies set",
              content: { "application/json": { schema: { $ref: "#/components/schemas/RefreshSuccessResponse" } } },
            },
            "401": { description: "Missing, invalid, expired or already rotated session", content: { "application/json": { schema: errorResponse } } },
            "403": { description: "CSRF error", content: { "application/json": { schema: errorResponse } } },
            "429": { description: "Rate limited", content: { "application/json": { schema: errorResponse } } },
          },
        },
      },
      "/auth/password-reset/request": {
        post: {
          tags: ["Auth"],
          summary: "Request a password reset email",
          description:
            "Always returns the same accepted response whether or not an active account matches the address. Delivery is asynchronous: a typed email event is published to the email processing queue.",
          operationId: "requestPasswordReset",
          requestBody: {
            required: true,
            content: { "application/json": { schema: { $ref: "#/components/schemas/PasswordResetRequest" } } },
          },
          responses: {
            "202": { description: "Accepted", content: { "application/json": { schema: { $ref: "#/components/schemas/MessageSuccessResponse" } } } },
            "422": { description: "Validation error", content: { "application/json": { schema: errorResponse } } },
            "429": { description: "Rate limited", content: { "application/json": { schema: errorResponse } } },
          },
        },
      },
      "/auth/password-reset/confirm": {
        post: {
          tags: ["Auth"],
          summary: "Confirm a password reset code",
          description:
            "Consumes a short-lived 7-character reset code, replaces the password hash with Argon2id, and revokes all existing sessions for the user.",
          operationId: "confirmPasswordReset",
          requestBody: {
            required: true,
            content: { "application/json": { schema: { $ref: "#/components/schemas/PasswordResetConfirmRequest" } } },
          },
          responses: {
            "200": { description: "Password reset", content: { "application/json": { schema: { $ref: "#/components/schemas/MessageSuccessResponse" } } } },
            "422": { description: "Invalid, expired or consumed code", content: { "application/json": { schema: errorResponse } } },
            "429": { description: "Rate limited", content: { "application/json": { schema: errorResponse } } },
          },
        },
      },
      "/auth/invitations/accept": {
        post: {
          tags: ["Auth"],
          summary: "Accept a business invitation",
          description:
            "Requires an authenticated user session and CSRF token. The raw token is single-use, expires after INVITATION_TTL_MINUTES, and must match the invited email address. Only the token hash is stored; rejected, expired and reused tokens return a not-found response.",
          operationId: "acceptInvitation",
          security: [{ cookieAuth: [], csrfToken: [] }],
          parameters: [{ $ref: "#/components/parameters/CsrfToken" }],
          requestBody: {
            required: true,
            content: { "application/json": { schema: { $ref: "#/components/schemas/AcceptInvitationRequest" } } },
          },
          responses: {
            "200": {
              description: "Invitation accepted",
              content: { "application/json": { schema: { $ref: "#/components/schemas/AcceptInvitationSuccessResponse" } } },
            },
            "401": { description: "Unauthenticated", content: { "application/json": { schema: errorResponse } } },
            "403": { description: "Forbidden/CSRF", content: { "application/json": { schema: errorResponse } } },
            "404": { description: "Invalid, expired, revoked or already accepted token", content: { "application/json": { schema: errorResponse } } },
            "409": { description: "User is already a member", content: { "application/json": { schema: errorResponse } } },
            "422": { description: "Validation error", content: { "application/json": { schema: errorResponse } } },
            "429": { description: "Rate limited", content: { "application/json": { schema: errorResponse } } },
          },
        },
      },
      "/businesses": {
        post: {
          tags: ["Businesses"],
          summary: "Create a business",
          description:
            "Creates a business for the authenticated user. Requires verified user email. Business email and environment (sandbox or production) must be provided.",
          operationId: "createBusiness",
          security: [{ cookieAuth: [], csrfToken: [] }],
          parameters: [{ $ref: "#/components/parameters/CsrfToken" }],
          requestBody: {
            required: true,
            content: { "application/json": { schema: { $ref: "#/components/schemas/CreateBusinessRequest" } } },
          },
          responses: {
            "201": {
              description: "Created",
              content: { "application/json": { schema: { $ref: "#/components/schemas/BusinessSuccessResponse" } } },
            },
            "401": { description: "Unauthenticated", content: { "application/json": { schema: errorResponse } } },
            "403": {
              description: "Forbidden or CSRF error (including unverified email)",
              content: { "application/json": { schema: errorResponse } },
            },
            "422": { description: "Validation error", content: { "application/json": { schema: errorResponse } } },
          },
        },
        get: {
          tags: ["Businesses"],
          summary: "List businesses for current user",
          operationId: "listBusinesses",
          security: [{ cookieAuth: [] }],
          responses: {
            "200": {
              description: "Businesses",
              content: { "application/json": { schema: { $ref: "#/components/schemas/BusinessesSuccessResponse" } } },
            },
            "401": { description: "Unauthenticated", content: { "application/json": { schema: errorResponse } } },
          },
        },
      },
      "/businesses/{businessPublicId}": {
        get: {
          tags: ["Businesses"],
          summary: "Get a business (tenant-scoped)",
          operationId: "getBusiness",
          security: [{ cookieAuth: [] }],
          parameters: [
            {
              name: "businessPublicId",
              in: "path",
              required: true,
              schema: { type: "string", pattern: "^[A-Z0-9]{7}$" },
              description: "Seven-character public business ID",
            },
          ],
          responses: {
            "200": {
              description: "Business",
              content: { "application/json": { schema: { $ref: "#/components/schemas/BusinessSuccessResponse" } } },
            },
            "401": { description: "Unauthenticated", content: { "application/json": { schema: errorResponse } } },
            "403": { description: "Forbidden", content: { "application/json": { schema: errorResponse } } },
            "404": { description: "Not found", content: { "application/json": { schema: errorResponse } } },
          },
        },
        patch: {
          tags: ["Businesses"],
          summary: "Update a business (tenant-scoped)",
          operationId: "updateBusiness",
          security: [{ cookieAuth: [], csrfToken: [] }],
          parameters: [
            {
              name: "businessPublicId",
              in: "path",
              required: true,
              schema: { type: "string", pattern: "^[A-Z0-9]{7}$" },
              description: "Seven-character public business ID",
            },
            { $ref: "#/components/parameters/CsrfToken" },
          ],
          requestBody: {
            required: true,
            content: { "application/json": { schema: { $ref: "#/components/schemas/UpdateBusinessRequest" } } },
          },
          responses: {
            "200": {
              description: "Updated",
              content: { "application/json": { schema: { $ref: "#/components/schemas/BusinessSuccessResponse" } } },
            },
            "401": { description: "Unauthenticated", content: { "application/json": { schema: errorResponse } } },
            "403": { description: "Forbidden/CSRF", content: { "application/json": { schema: errorResponse } } },
            "404": { description: "Not found", content: { "application/json": { schema: errorResponse } } },
            "422": { description: "Validation error", content: { "application/json": { schema: errorResponse } } },
          },
        },
      },
      "/businesses/{businessPublicId}/audit": {
        get: {
          tags: ["Businesses"],
          summary: "List tenant audit events",
          description:
            "Requires the view_audit business permission (owner or admin). Returns a tenant-safe projection with public actor identifiers and no audit metadata or internal keys.",
          operationId: "listTenantAudit",
          security: [{ cookieAuth: [] }],
          parameters: [
            { $ref: "#/components/parameters/BusinessPublicId" },
            { $ref: "#/components/parameters/RequestId" },
          ],
          responses: {
            "200": {
              description: "Audit events",
              content: { "application/json": { schema: { $ref: "#/components/schemas/TenantAuditSuccessResponse" } } },
            },
            "401": { description: "Unauthenticated", content: { "application/json": { schema: errorResponse } } },
            "403": { description: "Forbidden", content: { "application/json": { schema: errorResponse } } },
            "404": { description: "Business not found", content: { "application/json": { schema: errorResponse } } },
          },
        },
      },
      "/businesses/{businessPublicId}/members": {
        get: {
          tags: ["Members"],
          summary: "List active business members",
          description: "Requires the view_members permission (owner or admin).",
          operationId: "listMembers",
          security: [{ cookieAuth: [] }],
          parameters: [
            { $ref: "#/components/parameters/BusinessPublicId" },
            { $ref: "#/components/parameters/RequestId" },
          ],
          responses: {
            "200": {
              description: "Members",
              content: { "application/json": { schema: { $ref: "#/components/schemas/MembersSuccessResponse" } } },
            },
            "401": { description: "Unauthenticated", content: { "application/json": { schema: errorResponse } } },
            "403": { description: "Forbidden", content: { "application/json": { schema: errorResponse } } },
            "404": { description: "Business not found", content: { "application/json": { schema: errorResponse } } },
          },
        },
        post: {
          tags: ["Members"],
          summary: "Invite a business member",
          description:
            "Requires an active business and the invite_members permission (owner or admin). The owner role cannot be assigned by invitation. Only the token hash is stored; the raw single-use token is emailed once and expires after INVITATION_TTL_MINUTES.",
          operationId: "inviteMember",
          security: [{ cookieAuth: [], csrfToken: [] }],
          parameters: [
            { $ref: "#/components/parameters/BusinessPublicId" },
            { $ref: "#/components/parameters/CsrfToken" },
          ],
          requestBody: {
            required: true,
            content: { "application/json": { schema: { $ref: "#/components/schemas/InviteMemberRequest" } } },
          },
          responses: {
            "201": {
              description: "Invitation sent",
              content: { "application/json": { schema: { $ref: "#/components/schemas/InvitationSuccessResponse" } } },
            },
            "401": { description: "Unauthenticated", content: { "application/json": { schema: errorResponse } } },
            "403": { description: "Forbidden/CSRF", content: { "application/json": { schema: errorResponse } } },
            "404": { description: "Business not found", content: { "application/json": { schema: errorResponse } } },
            "409": { description: "Active invitation already exists", content: { "application/json": { schema: errorResponse } } },
            "422": { description: "Validation error", content: { "application/json": { schema: errorResponse } } },
          },
        },
      },
      "/businesses/{businessPublicId}/members/{userPublicId}": {
        delete: {
          tags: ["Members"],
          summary: "Remove a business member",
          description:
            "Requires the remove_members permission (owner or admin). Owners cannot be removed by admins, and the last active owner cannot be removed. The membership is marked inactive, not deleted.",
          operationId: "removeMember",
          security: [{ cookieAuth: [], csrfToken: [] }],
          parameters: [
            { $ref: "#/components/parameters/BusinessPublicId" },
            { $ref: "#/components/parameters/UserPublicId" },
            { $ref: "#/components/parameters/CsrfToken" },
          ],
          responses: {
            "200": {
              description: "Member removed",
              content: { "application/json": { schema: { $ref: "#/components/schemas/MemberSuccessResponse" } } },
            },
            "401": { description: "Unauthenticated", content: { "application/json": { schema: errorResponse } } },
            "403": { description: "Forbidden/CSRF", content: { "application/json": { schema: errorResponse } } },
            "404": { description: "Business or member not found", content: { "application/json": { schema: errorResponse } } },
            "409": { description: "Last owner cannot be removed", content: { "application/json": { schema: errorResponse } } },
          },
        },
        patch: {
          tags: ["Members"],
          summary: "Change a business member role",
          description:
            "Requires the change_roles permission (owner or admin). Roles are admin or member; the owner role can only be assigned through ownership transfer, and existing owners can only change through transfer.",
          operationId: "changeMemberRole",
          security: [{ cookieAuth: [], csrfToken: [] }],
          parameters: [
            { $ref: "#/components/parameters/BusinessPublicId" },
            { $ref: "#/components/parameters/UserPublicId" },
            { $ref: "#/components/parameters/CsrfToken" },
          ],
          requestBody: {
            required: true,
            content: { "application/json": { schema: { $ref: "#/components/schemas/ChangeMemberRoleRequest" } } },
          },
          responses: {
            "200": {
              description: "Role updated",
              content: { "application/json": { schema: { $ref: "#/components/schemas/MemberSuccessResponse" } } },
            },
            "401": { description: "Unauthenticated", content: { "application/json": { schema: errorResponse } } },
            "403": { description: "Forbidden/CSRF", content: { "application/json": { schema: errorResponse } } },
            "404": { description: "Business or member not found", content: { "application/json": { schema: errorResponse } } },
            "422": { description: "Validation error", content: { "application/json": { schema: errorResponse } } },
          },
        },
      },
      "/businesses/{businessPublicId}/members/{userPublicId}/transfer-ownership": {
        post: {
          tags: ["Members"],
          summary: "Transfer business ownership",
          description:
            "Owner-only. The current owner is atomically demoted to admin and the target member is promoted to owner.",
          operationId: "transferOwnership",
          security: [{ cookieAuth: [], csrfToken: [] }],
          parameters: [
            { $ref: "#/components/parameters/BusinessPublicId" },
            { $ref: "#/components/parameters/UserPublicId" },
            { $ref: "#/components/parameters/CsrfToken" },
          ],
          responses: {
            "200": {
              description: "Ownership transferred",
              content: { "application/json": { schema: { $ref: "#/components/schemas/MemberSuccessResponse" } } },
            },
            "401": { description: "Unauthenticated", content: { "application/json": { schema: errorResponse } } },
            "403": { description: "Forbidden/CSRF", content: { "application/json": { schema: errorResponse } } },
            "404": { description: "Business or member not found", content: { "application/json": { schema: errorResponse } } },
            "409": { description: "Target is already the owner", content: { "application/json": { schema: errorResponse } } },
          },
        },
      },
      "/businesses/{businessPublicId}/api-keys": {
        get: {
          tags: ["API Keys"],
          summary: "List company API keys",
          description:
            "Requires the manage_api_keys permission (owner or admin) and a user session. API keys cannot manage API keys. Revoked keys and key hashes are omitted.",
          operationId: "listCompanyApiKeys",
          security: [{ cookieAuth: [] }],
          parameters: [
            { $ref: "#/components/parameters/BusinessPublicId" },
            { $ref: "#/components/parameters/RequestId" },
          ],
          responses: {
            "200": {
              description: "Company API keys",
              content: { "application/json": { schema: { $ref: "#/components/schemas/ApiKeysSuccessResponse" } } },
            },
            "401": { description: "Unauthenticated", content: { "application/json": { schema: errorResponse } } },
            "403": { description: "Forbidden", content: { "application/json": { schema: errorResponse } } },
            "404": { description: "Business not found", content: { "application/json": { schema: errorResponse } } },
          },
        },
        post: {
          tags: ["API Keys"],
          summary: "Create a company API key",
          description:
            "Requires an active business, the manage_api_keys permission (owner or admin), and a user session. The plaintext key is returned only in this response; only its SHA-256 hash is stored. Keys expire after COMPANY_API_KEY_TTL_DAYS.",
          operationId: "createCompanyApiKey",
          security: [{ cookieAuth: [], csrfToken: [] }],
          parameters: [
            { $ref: "#/components/parameters/BusinessPublicId" },
            { $ref: "#/components/parameters/CsrfToken" },
          ],
          requestBody: {
            required: true,
            content: { "application/json": { schema: { $ref: "#/components/schemas/CreateApiKeyRequest" } } },
          },
          responses: {
            "201": {
              description: "API key created; copy the token now",
              content: { "application/json": { schema: { $ref: "#/components/schemas/ApiKeySecretSuccessResponse" } } },
            },
            "401": { description: "Unauthenticated", content: { "application/json": { schema: errorResponse } } },
            "403": { description: "Forbidden or CSRF error", content: { "application/json": { schema: errorResponse } } },
            "404": { description: "Business not found", content: { "application/json": { schema: errorResponse } } },
            "409": { description: "Public ID collision", content: { "application/json": { schema: errorResponse } } },
            "422": { description: "Validation error", content: { "application/json": { schema: errorResponse } } },
          },
        },
      },
      "/businesses/{businessPublicId}/api-keys/{apiKeyPublicId}/revoke": {
        post: {
          tags: ["API Keys"],
          summary: "Revoke a company API key",
          description:
            "Requires the manage_api_keys permission (owner or admin) and a user session. Revocation is a safety action and remains available even when the business is pending, suspended, or rejected.",
          operationId: "revokeCompanyApiKey",
          security: [{ cookieAuth: [], csrfToken: [] }],
          parameters: [
            { $ref: "#/components/parameters/BusinessPublicId" },
            { $ref: "#/components/parameters/ApiKeyPublicId" },
            { $ref: "#/components/parameters/CsrfToken" },
          ],
          responses: {
            "200": {
              description: "API key revoked",
              content: { "application/json": { schema: { $ref: "#/components/schemas/ApiKeySuccessResponse" } } },
            },
            "401": { description: "Unauthenticated", content: { "application/json": { schema: errorResponse } } },
            "403": { description: "Forbidden/CSRF", content: { "application/json": { schema: errorResponse } } },
            "404": { description: "Business or API key not found", content: { "application/json": { schema: errorResponse } } },
            "409": { description: "API key already revoked", content: { "application/json": { schema: errorResponse } } },
          },
        },
      },
      "/businesses/{businessPublicId}/api-keys/{apiKeyPublicId}/rotate": {
        post: {
          tags: ["API Keys"],
          summary: "Rotate a company API key",
          description:
            "Requires an active business, the manage_api_keys permission (owner or admin), and a user session. The old key is revoked and a new key is returned exactly once.",
          operationId: "rotateCompanyApiKey",
          security: [{ cookieAuth: [], csrfToken: [] }],
          parameters: [
            { $ref: "#/components/parameters/BusinessPublicId" },
            { $ref: "#/components/parameters/ApiKeyPublicId" },
            { $ref: "#/components/parameters/CsrfToken" },
          ],
          responses: {
            "200": {
              description: "API key rotated; copy the new token now",
              content: { "application/json": { schema: { $ref: "#/components/schemas/ApiKeySecretSuccessResponse" } } },
            },
            "401": { description: "Unauthenticated", content: { "application/json": { schema: errorResponse } } },
            "403": { description: "Forbidden or CSRF error", content: { "application/json": { schema: errorResponse } } },
            "404": { description: "Business or API key not found", content: { "application/json": { schema: errorResponse } } },
            "409": { description: "API key revoked or public ID collision", content: { "application/json": { schema: errorResponse } } },
          },
        },
      },
      "/businesses/{businessPublicId}/providers": {
        get: {
          tags: ["Providers"],
          summary: "List the provider registry",
          description:
            "Returns provider metadata only. Provider status indicates whether connections are enabled; credentials are never returned. Requires an active-business owner or admin user session; company API keys are rejected.",
          operationId: "listProviders",
          security: [{ cookieAuth: [] }],
          parameters: [
            { $ref: "#/components/parameters/BusinessPublicId" },
            { $ref: "#/components/parameters/RequestId" },
          ],
          responses: {
            "200": {
              description: "Provider catalog",
              content: { "application/json": { schema: { $ref: "#/components/schemas/ProviderCatalogSuccessResponse" } } },
            },
            "401": { description: "Unauthenticated", content: { "application/json": { schema: errorResponse } } },
            "404": { description: "Business not found", content: { "application/json": { schema: errorResponse } } },
          },
        },
      },
      "/businesses/{businessPublicId}/providers/connections": {
        get: {
          tags: ["Providers"],
          summary: "List provider connections",
          description:
            "Requires an active-business owner or admin user session. Company API keys and member sessions are rejected. Returns metadata only; credentials are never returned.",
          operationId: "listProviderConnections",
          security: [{ cookieAuth: [] }],
          parameters: [
            { $ref: "#/components/parameters/BusinessPublicId" },
            { $ref: "#/components/parameters/RequestId" },
          ],
          responses: {
            "200": {
              description: "Connections",
              content: { "application/json": { schema: { $ref: "#/components/schemas/ProviderConnectionsSuccessResponse" } } },
            },
            "401": { description: "Unauthenticated", content: { "application/json": { schema: errorResponse } } },
            "404": { description: "Business not found", content: { "application/json": { schema: errorResponse } } },
          },
        },
        post: {
          tags: ["Providers"],
          summary: "Create an encrypted provider connection",
          description:
            "Requires an active-business owner or admin user session; company API keys are rejected. Validates the supplied credential with the provider, encrypts it with KMS using businessId/connectionId/provider context, and stores only the ciphertext envelope. One connection is allowed per provider and environment.",
          operationId: "createProviderConnection",
          security: [{ cookieAuth: [], csrfToken: [] }],
          parameters: [
            { $ref: "#/components/parameters/BusinessPublicId" },
            { $ref: "#/components/parameters/CsrfToken" },
            { $ref: "#/components/parameters/RequestId" },
          ],
          requestBody: {
            required: true,
            content: { "application/json": { schema: { $ref: "#/components/schemas/CreateProviderConnectionRequest" } } },
          },
          responses: {
            "201": {
              description: "Connection created",
              content: { "application/json": { schema: { $ref: "#/components/schemas/ProviderConnectionSuccessResponse" } } },
            },
            "400": { description: "Provider not enabled", content: { "application/json": { schema: errorResponse } } },
            "401": { description: "Unauthenticated", content: { "application/json": { schema: errorResponse } } },
            "403": { description: "Forbidden/CSRF", content: { "application/json": { schema: errorResponse } } },
            "409": { description: "Connection already exists", content: { "application/json": { schema: errorResponse } } },
            "422": { description: "Validation error", content: { "application/json": { schema: errorResponse } } },
            "503": { description: "KMS or provider validation unavailable", content: { "application/json": { schema: errorResponse } } },
          },
        },
      },
      "/businesses/{businessPublicId}/providers/connections/{connectionPublicId}": {
        get: {
          tags: ["Providers"],
          summary: "Get a provider connection",
          description:
            "Requires an active-business owner or admin user session. Company API keys and member sessions are rejected. Returns metadata only; credentials are never returned.",
          operationId: "getProviderConnection",
          security: [{ cookieAuth: [] }],
          parameters: [
            { $ref: "#/components/parameters/BusinessPublicId" },
            { $ref: "#/components/parameters/ConnectionPublicId" },
            { $ref: "#/components/parameters/RequestId" },
          ],
          responses: {
            "200": {
              description: "Connection",
              content: { "application/json": { schema: { $ref: "#/components/schemas/ProviderConnectionSuccessResponse" } } },
            },
            "401": { description: "Unauthenticated", content: { "application/json": { schema: errorResponse } } },
            "404": { description: "Business or connection not found", content: { "application/json": { schema: errorResponse } } },
          },
        },
        delete: {
          tags: ["Providers"],
          summary: "Delete a provider connection",
          description:
            "Requires an active-business owner or admin user session; company API keys are rejected. This is a hard delete of the encrypted row; there is no soft delete or separate revocation workflow.",
          operationId: "deleteProviderConnection",
          security: [{ cookieAuth: [], csrfToken: [] }],
          parameters: [
            { $ref: "#/components/parameters/BusinessPublicId" },
            { $ref: "#/components/parameters/ConnectionPublicId" },
            { $ref: "#/components/parameters/CsrfToken" },
            { $ref: "#/components/parameters/RequestId" },
          ],
          responses: {
            "204": { description: "Connection deleted" },
            "401": { description: "Unauthenticated", content: { "application/json": { schema: errorResponse } } },
            "403": { description: "Forbidden/CSRF", content: { "application/json": { schema: errorResponse } } },
            "404": { description: "Business or connection not found", content: { "application/json": { schema: errorResponse } } },
          },
        },
      },
      "/businesses/{businessPublicId}/providers/connections/{connectionPublicId}/validate": {
        post: {
          tags: ["Providers"],
          summary: "Validate stored provider credentials synchronously",
          description:
            "Requires an active-business owner or admin user session; company API keys are rejected. Decrypts the stored envelope in the API using the exact businessId/connectionId/provider KMS context, calls the provider adapter, and returns the outcome immediately. Invalid credentials, provider outages, timeouts and credential-decryption failures are reported as distinct outcomes. Only definitive provider answers change connection status and lastValidatedAt.",
          operationId: "validateProviderConnection",
          security: [{ cookieAuth: [], csrfToken: [] }],
          parameters: [
            { $ref: "#/components/parameters/BusinessPublicId" },
            { $ref: "#/components/parameters/ConnectionPublicId" },
            { $ref: "#/components/parameters/CsrfToken" },
            { $ref: "#/components/parameters/RequestId" },
          ],
          responses: {
            "200": {
              description: "Validation completed",
              content: { "application/json": { schema: { $ref: "#/components/schemas/ProviderConnectionValidationSuccessResponse" } } },
            },
            "401": { description: "Unauthenticated", content: { "application/json": { schema: errorResponse } } },
            "403": { description: "Forbidden/CSRF", content: { "application/json": { schema: errorResponse } } },
            "404": { description: "Business or connection not found", content: { "application/json": { schema: errorResponse } } },
          },
        },
      },
      "/businesses/{businessPublicId}/providers/connections/{connectionPublicId}/rotate": {
        post: {
          tags: ["Providers"],
          summary: "Rotate provider credentials",
          description:
            "Requires an active-business owner or admin user session; company API keys are rejected. Validates the replacement credential before encrypting it under the same businessId/connectionId/provider context. The previous ciphertext is replaced only after validation succeeds.",
          operationId: "rotateProviderConnection",
          security: [{ cookieAuth: [], csrfToken: [] }],
          parameters: [
            { $ref: "#/components/parameters/BusinessPublicId" },
            { $ref: "#/components/parameters/ConnectionPublicId" },
            { $ref: "#/components/parameters/CsrfToken" },
            { $ref: "#/components/parameters/RequestId" },
          ],
          requestBody: {
            required: true,
            content: { "application/json": { schema: { $ref: "#/components/schemas/RotateProviderConnectionRequest" } } },
          },
          responses: {
            "200": {
              description: "Credentials rotated",
              content: { "application/json": { schema: { $ref: "#/components/schemas/ProviderConnectionSuccessResponse" } } },
            },
            "401": { description: "Unauthenticated", content: { "application/json": { schema: errorResponse } } },
            "403": { description: "Forbidden/CSRF", content: { "application/json": { schema: errorResponse } } },
            "404": { description: "Business or connection not found", content: { "application/json": { schema: errorResponse } } },
            "422": { description: "Validation error", content: { "application/json": { schema: errorResponse } } },
          },
        },
      },
      "/webhooks/paystack/{environment}/{publicId}": webhookPath("paystack"),
      "/webhooks/flutterwave/{environment}/{publicId}": webhookPath("flutterwave"),
      "/platform/businesses/{businessPublicId}/status": {
        patch: {
          tags: ["Platform"],
          summary: "Change a business lifecycle status",
          description:
            "Platform administrator only and session-only. Business owners cannot change lifecycle status through this endpoint. Suspend or reject requires a reason. Status changes are audited. Members cannot use pending, suspended or rejected businesses for normal tenant operations.",
          operationId: "changeBusinessStatus",
          security: [{ cookieAuth: [], csrfToken: [] }],
          parameters: [
            { $ref: "#/components/parameters/BusinessPublicId" },
            { $ref: "#/components/parameters/CsrfToken" },
            { $ref: "#/components/parameters/RequestId" },
          ],
          requestBody: {
            required: true,
            content: { "application/json": { schema: { $ref: "#/components/schemas/ChangeBusinessStatusRequest" } } },
          },
          responses: {
            "200": {
              description: "Status updated",
              content: { "application/json": { schema: { $ref: "#/components/schemas/BusinessStatusSuccessResponse" } } },
            },
            "401": { description: "Unauthenticated", content: { "application/json": { schema: errorResponse } } },
            "403": { description: "Platform administrator access required/CSRF", content: { "application/json": { schema: errorResponse } } },
            "404": { description: "Business not found", content: { "application/json": { schema: errorResponse } } },
            "422": { description: "Invalid status, unchanged status, or missing reason", content: { "application/json": { schema: errorResponse } } },
            "429": { description: "Rate limited", content: { "application/json": { schema: errorResponse } } },
          },
        },
      },
    },
    components: {
      securitySchemes: {
        cookieAuth: {
          type: "apiKey",
          in: "cookie",
          name: "payrail_session",
          description: "HTTP-only server-side session cookie (name configurable by environment).",
        },
        csrfToken: {
          type: "apiKey",
          in: "header",
          name: "X-CSRF-Token",
          description:
            "CSRF token required for cookie-authenticated state-changing requests; must match CSRF cookie and session binding.",
        },
        companyApiKey: {
          type: "http",
          scheme: "bearer",
          bearerFormat: "PayRail company API key",
          description:
            "PayRail-issued company API key sent as `Authorization: Bearer prk_xxxxxxxx.****` (or `X-Api-Key`). Scoped to one active business. If supplied, it is authoritative and does not fall back to session cookies. It never confers platform-administrator privileges, and membership, API-key, and provider-credential endpoints require a user session.",
        },
      },
      parameters: {
        RequestId: {
          name: "X-Request-Id",
          in: "header",
          required: false,
          schema: { type: "string", minLength: 1, maxLength: 128 },
        },
        CsrfToken: {
          name: "X-CSRF-Token",
          in: "header",
          required: true,
          schema: { type: "string" },
        },
        BusinessPublicId: {
          name: "businessPublicId",
          in: "path",
          required: true,
          description: "Public ID of the business; authorization is always checked against membership.",
          schema: { $ref: "#/components/schemas/PublicId" },
        },
        ConnectionPublicId: {
          name: "connectionPublicId",
          in: "path",
          required: true,
          description: "Public ID of the provider connection within the business.",
          schema: { $ref: "#/components/schemas/PublicId" },
        },
        UserPublicId: {
          name: "userPublicId",
          in: "path",
          required: true,
          description: "Public ID of the target user within the business.",
          schema: { $ref: "#/components/schemas/PublicId" },
        },
        ApiKeyPublicId: {
          name: "apiKeyPublicId",
          in: "path",
          required: true,
          description: "Public ID of the company API key within the business.",
          schema: { $ref: "#/components/schemas/PublicId" },
        },
      },
      schemas: {
        ErrorResponse: {
          type: "object",
          additionalProperties: false,
          required: ["success", "error", "request_id"],
          properties: {
            success: { type: "boolean", enum: [false] },
            error: {
              type: "object",
              additionalProperties: false,
              required: ["code", "message"],
              properties: {
                code: { type: "string" },
                message: { type: "string" },
                details: {},
              },
            },
            request_id: { type: "string" },
          },
        },
        SuccessMeta: {
          type: "object",
          required: ["success", "request_id"],
          properties: {
            success: { type: "boolean", enum: [true] },
            request_id: { type: "string" },
            message: { type: "string" },
          },
        },
        HealthSuccessResponse: {
          allOf: [
            { $ref: "#/components/schemas/SuccessMeta" },
            {
              type: "object",
              required: ["data"],
              properties: {
                data: {
                  type: "object",
                  required: ["status", "service", "version", "environment", "database", "time"],
                  properties: {
                    status: { type: "string", enum: ["ok"] },
                    service: { type: "string", example: "payrail-api" },
                    version: { type: "string", enum: ["v1"] },
                    environment: {
                      type: "string",
                      enum: ["development", "test", "production"],
                      example: environment,
                    },
                    database: { type: "string", enum: ["configured", "not_configured"] },
                    time: { type: "string", format: "date-time" },
                  },
                },
              },
            },
          ],
        },
        RegisterRequest: {
          type: "object",
          additionalProperties: false,
          required: ["email", "password", "firstName", "lastName"],
          properties: {
            email: { type: "string", format: "email" },
            password: { type: "string", minLength: 12 },
            firstName: { type: "string", minLength: 1, maxLength: 100 },
            lastName: { type: "string", minLength: 1, maxLength: 100 },
          },
        },
        LoginRequest: {
          type: "object",
          additionalProperties: false,
          required: ["email", "password"],
          properties: {
            email: { type: "string", format: "email" },
            password: { type: "string", minLength: 1 },
            businessPublicId: {
              $ref: "#/components/schemas/PublicId",
              description:
                "Explicit tenant choice. Required when the user has multiple active memberships; must match an active membership.",
            },
          },
        },
        VerifyEmailRequest: {
          type: "object",
          additionalProperties: false,
          required: ["email", "token"],
          properties: {
            email: { type: "string", format: "email", maxLength: 320 },
            token: {
              type: "string",
              pattern: "^[A-Z0-9]{7}$",
              minLength: 7,
              maxLength: 7,
              description: "Seven-character alphanumeric verification code; case-insensitive",
            },
          },
        },
        PasswordResetRequest: {
          type: "object",
          additionalProperties: false,
          required: ["email"],
          properties: { email: { type: "string", format: "email" } },
        },
        PasswordResetConfirmRequest: {
          type: "object",
          additionalProperties: false,
          required: ["token", "password"],
          properties: {
            token: {
              type: "string",
              pattern: "^[A-Z0-9]{7}$",
              minLength: 7,
              maxLength: 7,
              description: "Seven-character alphanumeric reset code; case-insensitive",
            },
            password: { type: "string", minLength: 12, maxLength: 128 },
          },
        },
        PublicId: {
          type: "string",
          pattern: "^[A-Z0-9]{7}$",
          description: "Seven-character alphanumeric public ID",
        },
        User: {
          type: "object",
          required: ["public_id", "email", "email_verified"],
          properties: {
            public_id: { $ref: "#/components/schemas/PublicId" },
            email: { type: "string", format: "email" },
            email_verified: { type: "boolean" },
          },
        },
        RegisterSuccessResponse: {
          allOf: [
            { $ref: "#/components/schemas/SuccessMeta" },
            {
              type: "object",
              required: ["data"],
              properties: {
                data: {
                  type: "object",
                  required: ["user", "csrf_token"],
                  properties: {
                    user: { $ref: "#/components/schemas/User" },
                    csrf_token: { $ref: "#/components/schemas/CsrfTokenValue" },
                  },
                },
              },
            },
          ],
        },
        LoginSuccessResponse: {
          allOf: [
            { $ref: "#/components/schemas/SuccessMeta" },
            {
              type: "object",
              required: ["data"],
              properties: {
                data: {
                  type: "object",
                  required: ["user", "csrf_token"],
                  properties: {
                    user: { $ref: "#/components/schemas/User" },
                    csrf_token: { $ref: "#/components/schemas/CsrfTokenValue" },
                  },
                },
              },
            },
          ],
        },
        CsrfTokenValue: {
          type: "string",
          minLength: 1,
          description:
            "Readable CSRF token matching the payrail_csrf cookie. The session token is never returned in JSON.",
        },
        RefreshSuccessResponse: {
          allOf: [
            { $ref: "#/components/schemas/SuccessMeta" },
            {
              type: "object",
              required: ["data"],
              properties: {
                data: {
                  type: "object",
                  required: ["authenticated", "csrf_token"],
                  properties: {
                    authenticated: { type: "boolean", enum: [true] },
                    csrf_token: { $ref: "#/components/schemas/CsrfTokenValue" },
                  },
                },
              },
            },
          ],
        },
        SessionSuccessResponse: {
          allOf: [
            { $ref: "#/components/schemas/SuccessMeta" },
            {
              type: "object",
              required: ["data"],
              properties: {
                data: {
                  type: "object",
                  required: ["authenticated", "user"],
                  properties: {
                    authenticated: { type: "boolean", enum: [true] },
                    user: { $ref: "#/components/schemas/User" },
                    business_public_id: {
                      oneOf: [{ $ref: "#/components/schemas/PublicId" }, { type: "null" }],
                      description: "Current session public business ID, if set",
                    },
                  },
                },
              },
            },
          ],
        },
        MessageSuccessResponse: {
          allOf: [
            { $ref: "#/components/schemas/SuccessMeta" },
            {
              type: "object",
              properties: {
                data: { type: "object", additionalProperties: true },
              },
            },
          ],
        },
        Address: {
          type: "object",
          additionalProperties: false,
          required: ["line1", "city", "country"],
          properties: {
            line1: { type: "string", minLength: 1, maxLength: 200 },
            line2: { type: ["string", "null"], maxLength: 200 },
            city: { type: "string", minLength: 1, maxLength: 120 },
            state: { type: ["string", "null"], maxLength: 120 },
            postalCode: { type: ["string", "null"], maxLength: 32 },
            country: {
              type: "string",
              minLength: 2,
              maxLength: 2,
              description: "ISO 3166-1 alpha-2 country code",
            },
          },
        },
        CreateBusinessRequest: {
          type: "object",
          additionalProperties: false,
          required: ["name", "email"],
          properties: {
            name: { type: "string", minLength: 1, maxLength: 200 },
            email: { type: "string", format: "email" },
            environment: {
              type: "string",
              enum: [...BUSINESS_ENVIRONMENTS],
              default: "sandbox",
              description: "Business operating environment: sandbox or production",
            },
            address: {
              oneOf: [{ $ref: "#/components/schemas/Address" }, { type: "null" }],
              description: "Optional standard address for the business",
            },
          },
        },
        UpdateBusinessRequest: {
          type: "object",
          additionalProperties: false,
          properties: {
            name: { type: "string", minLength: 1, maxLength: 200 },
            email: { type: "string", format: "email" },
          },
        },
        BusinessRole: {
          type: "string",
          enum: ["owner", "admin", "member"],
          description: "Business-scoped role. Platform administrator is a separate user privilege.",
        },
        BusinessStatus: {
          type: "string",
          enum: ["pending", "active", "suspended", "rejected"],
          description: "Lifecycle state. Only active businesses are available for normal tenant access.",
        },
        Business: {
          type: "object",
          required: [
            "public_id",
            "name",
            "slug",
            "email",
            "environment",
            "status",
            "created_at",
            "updated_at",
          ],
          properties: {
            public_id: { $ref: "#/components/schemas/PublicId" },
            name: { type: "string" },
            slug: { type: "string" },
            email: { type: "string", format: "email" },
            environment: { type: "string", enum: [...BUSINESS_ENVIRONMENTS] },
            status: { $ref: "#/components/schemas/BusinessStatus" },
            created_at: { type: "string", format: "date-time" },
            updated_at: { type: "string", format: "date-time" },
          },
        },
        BusinessSuccessResponse: {
          allOf: [
            { $ref: "#/components/schemas/SuccessMeta" },
            {
              type: "object",
              required: ["data"],
              properties: {
                data: {
                  type: "object",
                  required: ["business"],
                  properties: { business: { $ref: "#/components/schemas/Business" } },
                },
              },
            },
          ],
        },
        BusinessesSuccessResponse: {
          allOf: [
            { $ref: "#/components/schemas/SuccessMeta" },
            {
              type: "object",
              required: ["data"],
              properties: {
                data: {
                  type: "object",
                  required: ["businesses"],
                  properties: {
                    businesses: {
                      type: "array",
                      items: { $ref: "#/components/schemas/Business" },
                    },
                  },
                },
              },
            },
          ],
        },
        Member: {
          type: "object",
          additionalProperties: false,
          required: ["user_public_id", "email", "role", "status", "joined_at"],
          properties: {
            user_public_id: { $ref: "#/components/schemas/PublicId" },
            email: { type: "string", format: "email" },
            role: { $ref: "#/components/schemas/BusinessRole" },
            status: { type: "string", enum: ["active", "inactive"] },
            joined_at: { type: "string", format: "date-time" },
          },
        },
        MembersSuccessResponse: {
          allOf: [
            { $ref: "#/components/schemas/SuccessMeta" },
            {
              type: "object",
              required: ["data"],
              properties: {
                data: {
                  type: "object",
                  required: ["members"],
                  properties: { members: { type: "array", items: { $ref: "#/components/schemas/Member" } } },
                },
              },
            },
          ],
        },
        MemberSuccessResponse: {
          allOf: [
            { $ref: "#/components/schemas/SuccessMeta" },
            {
              type: "object",
              required: ["data"],
              properties: {
                data: {
                  type: "object",
                  required: ["member"],
                  properties: { member: { $ref: "#/components/schemas/Member" } },
                },
              },
            },
          ],
        },
        InviteMemberRequest: {
          type: "object",
          additionalProperties: false,
          required: ["email", "role"],
          properties: {
            email: { type: "string", format: "email", maxLength: 320 },
            role: {
              type: "string",
              enum: ["admin", "member"],
              description: "Ownership must be transferred explicitly and cannot be assigned by invitation.",
            },
          },
        },
        Invitation: {
          type: "object",
          additionalProperties: false,
          required: ["email", "role", "expires_at"],
          properties: {
            email: { type: "string", format: "email" },
            role: { $ref: "#/components/schemas/BusinessRole" },
            expires_at: { type: "string", format: "date-time" },
          },
          description: "The raw invitation token is sent once by email and is never returned in JSON.",
        },
        InvitationSuccessResponse: {
          allOf: [
            { $ref: "#/components/schemas/SuccessMeta" },
            {
              type: "object",
              required: ["data"],
              properties: {
                data: {
                  type: "object",
                  required: ["invitation"],
                  properties: { invitation: { $ref: "#/components/schemas/Invitation" } },
                },
              },
            },
          ],
        },
        AcceptInvitationRequest: {
          type: "object",
          additionalProperties: false,
          required: ["token"],
          properties: {
            token: {
              type: "string",
              minLength: 40,
              maxLength: 200,
              writeOnly: true,
              description: "Raw single-use invitation token from the email.",
            },
          },
        },
        AcceptedInvitation: {
          type: "object",
          additionalProperties: false,
          required: ["business_public_id", "role"],
          properties: {
            business_public_id: { $ref: "#/components/schemas/PublicId" },
            role: { $ref: "#/components/schemas/BusinessRole" },
          },
        },
        AcceptInvitationSuccessResponse: {
          allOf: [
            { $ref: "#/components/schemas/SuccessMeta" },
            {
              type: "object",
              required: ["data"],
              properties: { data: { $ref: "#/components/schemas/AcceptedInvitation" } },
            },
          ],
        },
        ChangeMemberRoleRequest: {
          type: "object",
          additionalProperties: false,
          required: ["role"],
          properties: { role: { type: "string", enum: ["admin", "member"] } },
        },
        TenantAuditEvent: {
          type: "object",
          additionalProperties: false,
          required: [
            "action",
            "actor_type",
            "actor_public_id",
            "resource_type",
            "resource_public_id",
            "created_at",
          ],
          properties: {
            action: { type: "string" },
            actor_type: { type: "string", enum: ["user", "platform_admin", "api_key", "system"] },
            actor_public_id: {
              oneOf: [{ $ref: "#/components/schemas/PublicId" }, { type: "null" }],
              description: "Public identifier; internal IDs and audit metadata are omitted.",
            },
            resource_type: { type: "string" },
            resource_public_id: {
              oneOf: [{ type: "string" }, { type: "null" }],
              description:
                "Public identifier or submission version. Internal ULIDs and free-form audit metadata are never returned.",
            },
            created_at: { type: "string", format: "date-time" },
          },
        },
        TenantAuditSuccessResponse: {
          allOf: [
            { $ref: "#/components/schemas/SuccessMeta" },
            {
              type: "object",
              required: ["data"],
              properties: {
                data: {
                  type: "object",
                  required: ["events"],
                  properties: {
                    events: { type: "array", items: { $ref: "#/components/schemas/TenantAuditEvent" } },
                  },
                },
              },
            },
          ],
        },
        ChangeBusinessStatusRequest: {
          type: "object",
          additionalProperties: false,
          required: ["status"],
          properties: {
            status: { $ref: "#/components/schemas/BusinessStatus" },
            reason: {
              type: "string",
              minLength: 10,
              maxLength: 1000,
              description: "Required for suspended and rejected.",
            },
          },
        },
        BusinessStatusChange: {
          type: "object",
          additionalProperties: false,
          required: ["business_public_id", "status"],
          properties: {
            business_public_id: { $ref: "#/components/schemas/PublicId" },
            status: { $ref: "#/components/schemas/BusinessStatus" },
          },
        },
        BusinessStatusSuccessResponse: {
          allOf: [
            { $ref: "#/components/schemas/SuccessMeta" },
            {
              type: "object",
              required: ["data"],
              properties: {
                data: {
                  type: "object",
                  required: ["business"],
                  properties: { business: { $ref: "#/components/schemas/BusinessStatusChange" } },
                },
              },
            },
          ],
        },
        ApiKey: {
          type: "object",
          additionalProperties: false,
          required: [
            "public_id",
            "name",
            "key_prefix",
            "created_by",
            "expires_at",
            "last_used_at",
            "revoked_at",
            "rotated_at",
            "created_at",
          ],
          properties: {
            public_id: { $ref: "#/components/schemas/PublicId" },
            name: { type: "string" },
            key_prefix: { type: "string" },
            created_by: { oneOf: [{ $ref: "#/components/schemas/PublicId" }, { type: "null" }] },
            expires_at: { oneOf: [{ type: "string", format: "date-time" }, { type: "null" }] },
            last_used_at: { oneOf: [{ type: "string", format: "date-time" }, { type: "null" }] },
            revoked_at: { oneOf: [{ type: "string", format: "date-time" }, { type: "null" }] },
            rotated_at: { oneOf: [{ type: "string", format: "date-time" }, { type: "null" }] },
            created_at: { type: "string", format: "date-time" },
          },
          description: "Key hashes and plaintext secrets are never exposed.",
        },
        ApiKeysSuccessResponse: {
          allOf: [
            { $ref: "#/components/schemas/SuccessMeta" },
            {
              type: "object",
              required: ["data"],
              properties: {
                data: {
                  type: "object",
                  required: ["api_keys"],
                  properties: {
                    api_keys: { type: "array", items: { $ref: "#/components/schemas/ApiKey" } },
                  },
                },
              },
            },
          ],
        },
        CreateApiKeyRequest: {
          type: "object",
          additionalProperties: false,
          required: ["name"],
          properties: { name: { type: "string", minLength: 1, maxLength: 120 } },
        },
        ApiKeySecret: {
          type: "object",
          additionalProperties: false,
          required: ["api_key", "token"],
          properties: {
            api_key: { $ref: "#/components/schemas/ApiKey" },
            token: {
              type: "string",
              pattern: "^prk_[A-Za-z0-9]{8}\\.[A-Za-z0-9_-]{40,}$",
              writeOnly: true,
              description: "One-time plaintext key. Store it safely; it cannot be retrieved again.",
            },
          },
        },
        ApiKeySecretSuccessResponse: {
          allOf: [
            { $ref: "#/components/schemas/SuccessMeta" },
            {
              type: "object",
              required: ["data"],
              properties: {
                data: { $ref: "#/components/schemas/ApiKeySecret" },
              },
            },
          ],
        },
        ApiKeySuccessResponse: {
          allOf: [
            { $ref: "#/components/schemas/SuccessMeta" },
            {
              type: "object",
              required: ["data"],
              properties: {
                data: {
                  type: "object",
                  required: ["api_key"],
                  properties: { api_key: { $ref: "#/components/schemas/ApiKey" } },
                },
              },
            },
          ],
        },
        ProviderCredentialField: {
          type: "object",
          additionalProperties: false,
          required: ["key", "label", "required", "description"],
          properties: {
            key: { type: "string", enum: ["secretKey", "webhookSecret"] },
            label: { type: "string" },
            required: { type: "boolean" },
            description: { type: "string" },
          },
        },
        ProviderDefinition: {
          type: "object",
          additionalProperties: false,
          required: [
            "name",
            "label",
            "status",
            "description",
            "credentialFields",
            "supportsConnectionValidation",
            "supportsWebhooks",
          ],
          properties: {
            name: { type: "string", enum: [...PROVIDER_NAMES] },
            label: { type: "string" },
            status: { type: "string", enum: ["available", "registry_only"] },
            description: { type: "string" },
            credentialFields: {
              type: "array",
              items: { $ref: "#/components/schemas/ProviderCredentialField" },
            },
            documentationUrl: { type: "string", format: "uri" },
            supportsConnectionValidation: { type: "boolean" },
            supportsWebhooks: { type: "boolean" },
          },
        },
        ProviderCatalogSuccessResponse: {
          allOf: [
            { $ref: "#/components/schemas/SuccessMeta" },
            {
              type: "object",
              required: ["data"],
              properties: {
                data: {
                  type: "object",
                  required: ["providers"],
                  properties: {
                    providers: {
                      type: "array",
                      items: { $ref: "#/components/schemas/ProviderDefinition" },
                    },
                  },
                },
              },
            },
          ],
        },
        ProviderCredentialValues: {
          type: "object",
          additionalProperties: false,
          required: ["secretKey"],
          properties: {
            secretKey: {
              type: "string",
              minLength: 1,
              maxLength: 512,
              writeOnly: true,
              description: "Transient provider secret key; encrypted before storage and never returned.",
            },
            webhookSecret: {
              type: "string",
              minLength: 1,
              maxLength: 512,
              writeOnly: true,
              description: "Optional transient webhook signing secret; encrypted before storage.",
            },
          },
        },
        CreateProviderConnectionRequest: {
          type: "object",
          additionalProperties: false,
          required: ["provider", "environment", "displayName", "credentials"],
          properties: {
            provider: { type: "string", enum: [...PROVIDER_NAMES] },
            environment: {
              type: "string",
              enum: [...PROVIDER_ENVIRONMENTS],
              description: "Immutable test or live environment for this connection.",
            },
            displayName: { type: "string", minLength: 1, maxLength: 120 },
            credentials: { $ref: "#/components/schemas/ProviderCredentialValues" },
          },
        },
        RotateProviderConnectionRequest: {
          type: "object",
          additionalProperties: false,
          required: ["credentials"],
          properties: { credentials: { $ref: "#/components/schemas/ProviderCredentialValues" } },
        },
        WebhookAcceptedResponse: {
          type: "object",
          additionalProperties: false,
          required: ["success", "request_id", "data"],
          properties: {
            success: { type: "boolean", const: true },
            request_id: { $ref: "#/components/schemas/RequestId" },
            data: {
              type: "object",
              additionalProperties: false,
              required: ["received", "event_type", "category", "duplicate"],
              properties: {
                received: { type: "boolean", const: true },
                event_id: { type: "string", description: "Internal webhook event ID. Omitted when duplicate is true." },
                event_public_id: { $ref: "#/components/schemas/PublicId", description: "Omitted when duplicate is true." },
                event_type: { type: "string" },
                category: {
                  type: "string",
                  enum: ["payment.succeeded", "payment.failed", "refund", "other", "unclassified"],
                },
                duplicate: { type: "boolean" },
              },
            },
          },
          description: "Acknowledgement sent only after the verified event row is committed.",
        },
        ProviderConnection: {
          type: "object",
          additionalProperties: false,
          required: [
            "publicId",
            "provider",
            "environment",
            "displayName",
            "externalAccountId",
            "webhookUrl",
            "status",
            "lastValidatedAt",
            "createdAt",
            "updatedAt",
          ],
          properties: {
            publicId: { $ref: "#/components/schemas/PublicId" },
            provider: { type: "string", enum: [...PROVIDER_NAMES] },
            environment: { type: "string", enum: [...PROVIDER_ENVIRONMENTS] },
            displayName: { type: "string" },
            webhookUrl: {
              type: "string",
              format: "uri",
              description: "Provider-specific inbound webhook URL generated from the public connection ID and configured API origin.",
            },
            externalAccountId: {
              oneOf: [{ type: "string" }, { type: "null" }],
              description: "Non-secret provider account identifier, when available.",
            },
            status: { type: "string", enum: ["active", "paused", "disconnected"] },
            lastValidatedAt: {
              oneOf: [{ type: "string", format: "date-time" }, { type: "null" }],
            },
            createdAt: { type: "string", format: "date-time" },
            updatedAt: { type: "string", format: "date-time" },
          },
          description: "Credential ciphertext, data keys and internal IDs are never exposed.",
        },
        ProviderCredentialValidationResult: {
          type: "object",
          additionalProperties: false,
          required: ["outcome", "valid", "checkedAt"],
          properties: {
            outcome: {
              type: "string",
              enum: [
                "valid",
                "invalid_credentials",
                "provider_unavailable",
                "provider_timeout",
                "credential_decryption_failed",
              ],
              description:
                "Distinguishes a definitive credential answer from transient provider or KMS failures.",
            },
            valid: { type: "boolean" },
            reason: { type: "string", description: "Safe, non-secret explanation for a failed outcome." },
            checkedAt: { type: "string", format: "date-time" },
            externalAccountId: {
              type: "string",
              description: "Non-secret provider account identifier, when available.",
            },
          },
        },
        ProviderConnectionValidationSuccessResponse: {
          allOf: [
            { $ref: "#/components/schemas/SuccessMeta" },
            {
              type: "object",
              required: ["data"],
              properties: {
                data: {
                  type: "object",
                  required: ["connection", "validation"],
                  properties: {
                    connection: { $ref: "#/components/schemas/ProviderConnection" },
                    validation: { $ref: "#/components/schemas/ProviderCredentialValidationResult" },
                  },
                },
              },
            },
          ],
        },
        ProviderConnectionSuccessResponse: {
          allOf: [
            { $ref: "#/components/schemas/SuccessMeta" },
            {
              type: "object",
              required: ["data"],
              properties: {
                data: {
                  type: "object",
                  required: ["connection"],
                  properties: {
                    connection: { $ref: "#/components/schemas/ProviderConnection" },
                    webhook_secret_once: {
                      type: "string",
                      description:
                        "Generated Flutterwave webhook signing secret. Present only when PayRail generated it; Paystack secrets are caller-supplied and are never generated. Store it now because it is never returned again.",
                    },
                  },
                },
              },
            },
          ],
        },
        ProviderConnectionsSuccessResponse: {
          allOf: [
            { $ref: "#/components/schemas/SuccessMeta" },
            {
              type: "object",
              required: ["data"],
              properties: {
                data: {
                  type: "object",
                  required: ["connections"],
                  properties: {
                    connections: {
                      type: "array",
                      items: { $ref: "#/components/schemas/ProviderConnection" },
                    },
                  },
                },
              },
            },
          ],
        },
      },
    },
  };
}
