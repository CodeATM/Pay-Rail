# PayRail Architecture

**Status:** Living architecture source of truth for the implemented repository  
**Last verified:** 2026-11-24  
**Verification basis:** repository source, schemas, tests, infrastructure definitions, scripts, and workflows in this checkout

This document describes what PayRail **actually implements today**. It is the central architecture reference. See [Architecture change log](./ARCHITECTURE_CHANGELOG.md) for dated changes and verification results.

## Status legend

- **Implemented** — present in source and wired into the current runtime path and/or tests.
- **Partially implemented** — code or schema exists, but the end-to-end runtime path is not active, not exposed, or does not complete the workflow.
- **Planned** — described in design docs or type stubs, but no implemented runtime path exists.
- **Deprecated** — retained for compatibility or historical reasons and not used by current application code.

> **Migration boundary:** human-owned migration artifacts are present. `0001_glamorous_adam_warlock.sql` creates `provider_connections`, `connection_environment` and the `remita`/`bachs` enum values. `0002_productive_quicksilver.sql` adds `memberships.role` but currently fails on a non-`IMMUTABLE` partial-index predicate that uses `now()`; the schema source and invitation service were corrected, but the SQL artifact still requires human correction before deployment. This work did not generate, edit or apply any migration; `npm run db:check` passed and application remains a human decision.

---

## A. System scope and context

PayRail is currently a backend-first, multi-tenant payments reliability foundation. It implements:

- versioned HTTP APIs behind one API Gateway route;
- PostgreSQL-backed user authentication, sessions, CSRF protection, email verification, and password reset;
- business registration and membership-based tenancy;
- provider connection catalog, creation, synchronous credential validation, rotation, listing, retrieval, deletion, and explicit synchronous revalidation;
- KMS envelope encryption with API-scoped encryption and decryption paths;
- typed email events through SQS, rendered with React Email and delivered by Resend;
- signed inbound webhook acceptance with raw-byte persistence and database-enforced idempotency;
- a PostgreSQL schema for payments, webhooks, delivery attempts, reconciliation, and outbox concepts.

It does **not** currently implement a frontend application, transaction APIs, live payment flows, outbound webhook delivery, asynchronous credential revalidation, reconciliation workers, outbox dispatch, or adapters for Remita and BACHs.

```mermaid
flowchart LR
    Browser["Browser or API client"] -->|"HTTPS with cookies"| ApiGateway["API Gateway HTTP API<br/>$default route"]
    GitHub["GitHub Actions"] -->|"OIDC assumed role"| Aws["AWS account<br/>eu-north-1"]
    Operator["Human operator"] -->|"scripts and SST CLI"| Aws

    ApiGateway --> ApiLambda["API Lambda<br/>Express via serverless-http"]

    ApiLambda --> Postgres[("PostgreSQL<br/>hosted or local Docker")]
    ApiLambda -->|"typed email events"| EmailQueue[("SQS email queue")]
    ApiLambda -->|"GenerateDataKey and Decrypt<br/>scoped context"| Kms["AWS KMS"]
    ApiLambda -->|"synchronous credential validation"| Paystack["Paystack API"]
    ApiLambda -->|"synchronous credential validation"| Flutterwave["Flutterwave API"]

    EmailQueue --> EmailWorker["Email worker Lambda"]

    EmailWorker --> Resend["Resend"]

    ApiLambda --> Logs["CloudWatch Logs and alarms"]
    EmailWorker --> Logs
```

### Implemented boundaries

| Boundary | Status | Notes |
|---|---|---|
| HTTP API under `/api/v1` | **Implemented** | Auth, businesses, and nested provider-connection endpoints. |
| Web browser UI | **Planned** | No frontend directory or application exists in `apps/`. |
| PostgreSQL persistence | **Implemented for current runtime tables** | Drizzle client and schema source. The `webhook_events` source shape required by ingress awaits a human-owned migration; no migration was generated or applied here. |
| Provider credential encryption | **Implemented** | API encrypts and decrypts with scoped key-policy grants. Split package subpaths are enforced by tests. |
| Paystack and Flutterwave credential validation | **Implemented** | Used on connection create, rotate, and explicit `/validate`; no payment API flow. |
| Payment transaction processing | **Planned** | Schema exists; no API or worker implements it. |
| Inbound webhook ingestion | **Implemented** | Public Paystack/Flutterwave routes mounted before JSON parsing, with signature verification and durable dedupe insert. Outbound delivery and replay are not implemented. |
| Reconciliation | **Planned** | Schema exists; no worker or scheduler implements it. |
| Transactional outbox dispatch | **Planned** | Schema exists; no dispatcher implements it. |

---

## B. Technology stack and repository layout

### Implemented stack

| Layer | Technology |
|---|---|
| Language/runtime | TypeScript, Node.js 22 |
| API | Express 5, `serverless-http` |
| Infrastructure | SST v3, AWS Lambda, API Gateway HTTP API, SQS, CloudWatch, IAM, KMS |
| Database | PostgreSQL 17, Drizzle ORM, `pg` |
| Validation | Zod |
| Email | Typed SQS events, React Email, Resend |
| Provider crypto | AES-256-GCM envelope encryption with AWS KMS data keys |
| Testing | Vitest |
| CI/CD | GitHub Actions with pinned actions, OIDC deploy roles, and repository validation scripts |

### Workspace map

| Path | Role | Current status |
|---|---|---|
| `apps/api` | Local Express server and HTTP Lambda handler | **Implemented** |
| `apps/workers` | Email Lambda entry point only | **Implemented** |
| `packages/config` | Zod-validated environment contract | **Implemented** |
| `packages/database` | Drizzle client, schema, public-ID helpers | **Implemented** |
| `packages/shared` | IDs, errors, time/money helpers, address and token utilities | **Implemented** |
| `packages/email-contracts` | Event schema, SQS publisher, React Email templates, renderer, Resend worker | **Implemented** |
| `packages/providers` | Provider registry, validation interface, Paystack and Flutterwave adapters | **Implemented** |
| `packages/provider-credentials` | Split encrypt/decrypt KMS envelope implementations used only by the API | **Implemented** |
| `infrastructure` | SST app wiring with KMS, stage rules, CloudFormation OIDC/roles | **Implemented** |
| `scripts` | Build, config validation, deploy/secret wrappers, migration checks | **Implemented** |
| `tests` | Cross-package integration and regression tests | **Implemented** |

There is no `apps/web`, `apps/dashboard`, or equivalent frontend application, and the API does not serve static application assets. The Scalar UI at `/api/v1/docs` and the generated files under `email-previews/` are documentation/email artifacts, not a product frontend.

---

## C. API surface and request lifecycle

### Implemented route tree

The production handler mounts public provider webhook routes outside `/api/v1`. Dashboard endpoints remain under `/api/v1`.

| Method/path | Purpose | Auth/authorization |
|---|---|---|
| `POST /webhooks/paystack/:environment/:publicId` | Durable Paystack webhook acceptance | Provider signature only |
| `POST /webhooks/flutterwave/:environment/:publicId` | Durable Flutterwave webhook acceptance | Provider signature only |
| `GET /api/v1/health` | Liveness/configuration check | Public |
| `GET /api/v1/openapi.json` | Generated OpenAPI 3.1 document | Public |
| `GET /api/v1/docs` | Scalar API reference page | Public |
| `POST /api/v1/auth/register` | Register user/profile/verification code and start session | Public, rate limited |
| `POST /api/v1/auth/login` | Start session and set cookies | Public, rate limited |
| `POST /api/v1/auth/refresh` | Rotate current session | Session cookie + CSRF |
| `POST /api/v1/auth/logout` | Revoke session and clear cookies | Authenticated session + CSRF |
| `GET /api/v1/auth/session` | Current session/user identity | Authenticated session |
| `POST /api/v1/auth/email-verification/request` | Send verification code | Authenticated session + CSRF |
| `POST /api/v1/auth/email-verification/confirm` | Confirm code and mark email verified | Public, rate limited |
| `POST /api/v1/auth/password-reset/request` | Request reset code | Public, rate limited |
| `POST /api/v1/auth/password-reset/confirm` | Reset password and revoke sessions | Public, rate limited |
| `POST /api/v1/businesses` | Create business and creator membership (role column is schema-source only) | Authenticated session + CSRF |
| `GET /api/v1/businesses` | List businesses for current user | Authenticated session |
| `GET /api/v1/businesses/:businessPublicId` | Get business | Active membership |
| `PATCH /api/v1/businesses/:businessPublicId` | Update business | Active membership + CSRF |
| `GET /api/v1/businesses/:businessPublicId/providers` | Provider registry catalog | Active-business owner/admin session; API keys rejected |
| `GET /api/v1/businesses/:businessPublicId/providers/connections` | List connections | Active-business owner/admin session; API keys rejected |
| `POST /api/v1/businesses/:businessPublicId/providers/connections` | Create encrypted connection | Active-business owner/admin session + CSRF |
| `GET /api/v1/businesses/:businessPublicId/providers/connections/:connectionPublicId` | Get connection metadata | Active-business owner/admin session; API keys rejected |
| `POST /api/v1/businesses/:businessPublicId/providers/connections/:connectionPublicId/validate` | Validate stored credentials synchronously | Active-business owner/admin session + CSRF |
| `POST /api/v1/businesses/:businessPublicId/providers/connections/:connectionPublicId/rotate` | Rotate encrypted credentials | Active-business owner/admin session + CSRF |
| `DELETE /api/v1/businesses/:businessPublicId/providers/connections/:connectionPublicId` | Delete connection | Active-business owner/admin session + CSRF |

The legacy test-only `POST /api/webhooks/:provider` router in `apps/api/src/routes/webhook.ts` is retained for regression coverage. The active routes are the four provider/environment paths above, generated from `providerConnections.publicId` and returned as `webhookUrl` by provider-connection management endpoints. No dashboard session, CSRF token, or API key is accepted by the public ingress routes.

```mermaid
flowchart TD
    Request["HTTP request"] --> ApiGateway["API Gateway $default route"]
    ApiGateway --> Lambda["Lambda with serverless-http"]
    Lambda --> RequestId["requestContext<br/>request ID and response header"]
    RequestId --> Cors["CORS middleware<br/>exact-origin allow-list"]
    Cors --> Webhook{"Path starts /webhooks?"}
    Webhook -->|"Yes"| Ingress["Provider webhook ingress<br/>raw body, signature, dedupe insert"]
    Webhook -->|"No"| Docs{"Docs or OpenAPI path?"}
    Ingress --> ErrorHandler
    Docs -->|"Yes"| PublicDocs["OpenAPI JSON or Scalar docs"]
    Docs -->|"No"| Json["express.json<br/>1 MB limit with rawBody capture"]
    PublicDocs --> Response["HTTP response"]
    Json --> V1Router["/api/v1 router"]
    V1Router --> Health{"Health path?"}
    Health -->|"Yes"| HealthController["Health controller<br/>no DB connection"]
    Health -->|"No"| SessionAuth["sessionAuth<br/>find and touch active session"]
    SessionAuth --> RateLimit["Router rate limits"]
    RateLimit --> Validation["Zod body validation<br/>where declared"]
    Validation --> Controller["Controller and service"]
    Controller --> Database[("PostgreSQL")]
    Controller --> Kms["AWS KMS"]
    Controller --> Sqs[("SQS publishers")]
    Controller --> Result["JSON success or 204"]
    HealthController --> Result
    Result --> Response
    Controller --> ErrorHandler["Error middleware<br/>notFoundHandler then createErrorHandler"]
    ErrorHandler --> StructuredLog["Structured error log<br/>redacted details"]
```

Key implementation details:

- Middleware order in `apps/api/src/app.ts` is request context, CORS, production provider webhook ingress, optional injected webhook routers, public OpenAPI/docs routes, JSON body parsing, the `/api/v1` router, then 404 and error handlers.
- Ingress uses `express.raw({ type: "*/*", limit: "1mb" })` and stores the exact bytes in `req.rawBody`. JSON is parsed only after signature verification.
- Provider/environment routing is validated against the stored connection before credentials are decrypted or signatures are checked. Routing, signature, and credential failures all return generic `401`; malformed signed JSON returns `400`; persistence failures return `500`.
- `requestContext` accepts a validated `x-request-id` or creates a ULID, and echoes it on the response.
- CORS rejects wildcard origins; allowed methods are `GET`, `POST`, `PATCH`, `DELETE`, and `OPTIONS`. Allowed preflight requests return `204`.
- JSON bodies are limited to 1 MB. The raw buffer is preserved as `req.rawBody` for signature verification.
- There is no cookie parser middleware; cookies are read directly by the identity cookie helper.
- `sessionAuth` populates `req.auth` only for a valid active session. Route-level guards reject anonymous requests where required.
- CSRF applies to authenticated unsafe methods. Safe methods are `GET`, `HEAD`, and `OPTIONS`.
- Auth and business routers apply **Partially implemented** in-process rate limits backed by a local `Map`; state is not shared across Lambda instances.
- When no database is configured, `/api/v1/health` still responds, while all later v1 routes return `503 service_unavailable`.
- Errors normalize through `AppError` subclasses and Zod issues into JSON with `success: false`, `error.code`, `error.message`, optional details, and `request_id`.
- Structured logging redacts sensitive keys, credential-bearing URLs, bearer tokens, and inline secrets.

### Identity, tenancy, and authorization model

- Users store hashed passwords and optional email verification timestamps.
- Sessions are server-side rows with opaque random tokens. Only SHA-256 token hashes and CSRF token hashes are stored.
- Sessions have absolute and idle expiry; valid requests refresh `lastSeenAt`.
- Email verification and password reset use short single-use hashed codes.
- Registration creates a user, profile, verification code, and session. Business creation is a separate `POST /api/v1/businesses` call and requires verified email.
- Business creation inserts a creator membership. The `userRole` enum (`owner`, `admin`, `member`) is unused, so there is no role-based access control.
- Business-scoped routes resolve the public business ID and require an active membership before performing work.
- Public IDs are seven-character opaque handles. Internal ULIDs are not returned by API responses.
- Provider credential values are never returned by list/get endpoints.

---

## D. Authentication and session flow

```mermaid
sequenceDiagram
    participant Client as Browser or client
    participant Api as Express API
    participant Db as PostgreSQL
    participant Sqs as SQS email queue
    participant Worker as Email worker
    participant Resend as Resend

    Client->>Api: POST /api/v1/auth/register
    Api->>Db: Insert user, profile, hashed verification code
    Api->>Sqs: Publish auth.email_verification
    Api->>Db: Insert session token hash and expiry metadata
    Api-->>Client: 201 with public user and cookies

    Client->>Api: POST /api/v1/businesses after email verification
    Api->>Db: Insert business, creator membership, optional address
    Api->>Sqs: Publish business.registration_confirmation
    Api-->>Client: 201 with public business

    Client->>Api: POST /api/v1/auth/login
    Api->>Db: Look up user by email
    Api->>Api: Verify password hash
    Api->>Db: Insert session token hash and expiry metadata
    Api-->>Client: Set session and CSRF cookies

    Client->>Api: POST protected route with cookies and x-csrf-token
    Api->>Db: Find active session by token hash
    Api->>Db: Touch session lastSeenAt
    Api->>Api: Compare CSRF header, cookie, and session hash
    Api->>Db: Run authorized operation
    Api-->>Client: JSON response with request_id

    Client->>Api: POST /api/v1/auth/email-verification/request
    Api->>Db: Insert hashed one-time verification code
    Api->>Sqs: Publish auth.email_verification
    Sqs->>Worker: Deliver event
    Worker->>Resend: Send templated email

    Client->>Api: POST /api/v1/auth/email-verification/confirm
    Api->>Db: Verify unused unexpired code hash
    Api->>Db: Set emailVerifiedAt and consume token

    Client->>Api: POST /api/v1/auth/refresh
    Api->>Db: Rotate session hash and mark replacement
    Api-->>Client: Set refreshed cookies

    Client->>Api: POST /api/v1/auth/logout
    Api->>Db: Revoke session by ID
    Api-->>Client: Clear session and CSRF cookies
```

**Implemented:** registration, login, logout, session creation/rotation, CSRF, password hashing, password reset, email verification, hashed token storage.

**Security notes:**

- Verification and reset codes are single-use and expiry-checked.
- Password reset confirmation revokes active sessions.
- Session cookies are HTTP-only; production cookie security follows `NODE_ENV`.
- Logs redact cookies, authorization headers, tokens, secrets, and credential-related fields.

---

## E. Data model

The ER diagram reflects the **Drizzle schema source**, including `provider_connections`. Its migration artifact exists but was not applied in this work, and the runtime RBAC role column is schema-source only. Tables that differ between schema source and migration history are called out below.

```mermaid
erDiagram
    USERS ||--o| PROFILES : has
    USERS ||--o{ MEMBERSHIPS : has
    USERS ||--o{ SESSIONS : has
    USERS ||--o{ EMAIL_VERIFICATION_TOKENS : has
    USERS ||--o{ PASSWORD_RESET_TOKENS : has
    USERS ||--o{ ADDRESSES : owns
    BUSINESSES ||--o{ MEMBERSHIPS : has
    BUSINESSES ||--o{ SESSIONS : selected
    BUSINESSES ||--o{ ADDRESSES : owns
    BUSINESSES ||--o{ AUDIT_LOGS : has
    BUSINESSES ||--o{ API_KEYS : has
    BUSINESSES ||--o{ PROVIDER_ACCOUNTS : has
    BUSINESSES ||--o{ PROVIDER_CONNECTIONS : has
    BUSINESSES ||--o{ PAYMENT_TRANSACTIONS : has
    BUSINESSES ||--o{ WEBHOOK_ENDPOINTS : has
    BUSINESSES ||--o{ WEBHOOK_EVENTS : has
    BUSINESSES ||--o{ OUTBOX_MESSAGES : has
    BUSINESSES ||--o{ RECONCILIATION_RUNS : has
    PROVIDER_ACCOUNTS ||--o{ PAYMENT_TRANSACTIONS : scopes
    PROVIDER_ACCOUNTS ||--o{ WEBHOOK_ENDPOINTS : has
    PROVIDER_ACCOUNTS ||--o{ WEBHOOK_EVENTS : has
    PROVIDER_ACCOUNTS ||--o{ RECONCILIATION_RUNS : has
    WEBHOOK_EVENTS ||--o{ DELIVERY_ATTEMPTS : has
    WEBHOOK_EVENTS ||--o{ RECONCILIATION_ISSUES : has
    RECONCILIATION_RUNS ||--o{ RECONCILIATION_ISSUES : has
    OUTBOX_MESSAGES ||--o| WEBHOOK_EVENTS : publishes

    USERS {
        varchar26 id PK
        varchar7 publicId UK
        text email UK
        text passwordHash
        timestamp emailVerifiedAt
        boolean isActive
    }
    BUSINESSES {
        varchar26 id PK
        varchar7 publicId UK
        text name
        text slug UK
        text email
        enum environment
        enum status
    }
    MEMBERSHIPS {
        varchar26 id PK
        varchar26 userId FK
        varchar26 businessId FK
        enum status
    }
    SESSIONS {
        varchar26 id PK
        varchar26 userId FK
        varchar26 businessId FK
        text tokenHash UK
        text csrfTokenHash
        timestamp expiresAt
        timestamp idleExpiresAt
        timestamp lastSeenAt
        timestamp revokedAt
    }
    PROVIDER_CONNECTIONS {
        varchar26 id PK
        varchar7 publicId UK
        varchar26 businessId FK
        enum provider
        enum environment
        text displayName
        text externalAccountId
        text secretCiphertext
        text encryptedDataKey
        text kmsKeyArn
        enum status
        timestamp lastValidatedAt
    }
    PROVIDER_ACCOUNTS {
        text id PK
        varchar7 publicId UK
        varchar26 businessId FK
        enum provider
        text secretKeyCiphertext
        text webhookSecretCiphertext
        text encryptedDataKey
        text kmsKeyArn
    }
    PAYMENT_TRANSACTIONS {
        text id PK
        varchar7 publicId UK
        varchar26 businessId FK
        text providerAccountId FK
        text providerTransactionId
        integer amount
        text currency
        text status
        timestamp occurredAt
    }
    WEBHOOK_EVENTS {
        text id PK
        varchar7 publicId UK
        varchar26 businessId FK
        text providerAccountId FK
        text providerEventId
        text dedupeKey
        text eventType
        text rawBody
        jsonb payload
        enum verificationStatus
        timestamp signatureValidatedAt
        timestamp receivedAt
    }
```

#### Applied versus schema-only

- **Migrated and runtime-backed:** `users`, `profiles`, `businesses`, `memberships`, `sessions`, `email_verification_tokens`, `password_reset_tokens`, `addresses`.
- **Migrated and partially runtime-backed:** `audit_logs`. Only provider-connection created/rotated/validated/deleted actions are currently written; auth, business, membership, webhook, and replay actions are not audited.
- **Schema-source only:** `payment_transactions`, `delivery_attempts`, `outbox_messages`, `reconciliation_runs`, `reconciliation_issues`. They have no active API or worker implementation.
- **Runtime-backed after human migration:** `provider_accounts`, `webhook_endpoints`, and the current `webhook_events` source shape. The applied migration still contains the earlier webhook shape; no migration was generated or applied in this work.
- **Active M2 surface:** `api_keys` is used by company API-key authentication for allowed M2 routes, but API keys are rejected for provider-credential routes.
- **Migration artifact present, application unverified:** `provider_connections` and `connection_environment` are created by `0001_glamorous_adam_warlock.sql`, which also adds `remita` and `bachs` to `provider_name`. This work did not generate, edit or apply that artifact.
- **Migration defect requiring human correction:** `0002_productive_quicksilver.sql` includes a partial unique index whose predicate uses `now()`. PostgreSQL rejects that predicate because it is not `IMMUTABLE`, so `npm run db:migrate` fails. The schema source now uses an immutable predicate and `inviteMember` revokes expired invitations before inserting a replacement, but the SQL artifact remains human-owned.
- **Application-dependent role column:** `0002_productive_quicksilver.sql` adds `memberships.role`, but because migration 0002 currently fails, deployed databases may still lack it. `authorizeTenant` consumes the owner/admin/member matrix from the schema source.
- `addresses.country` accepts only two-character ISO alpha-2 codes normalized to uppercase. Full country names such as `Nigeria` are not accepted or normalized.
- Monetary amounts are integer minor units. `payment_transactions.amount` is an `integer`, not a floating-point field.
- Internal key column types are not uniform: some tables use `varchar(26)` and others use `text`.

#### Identifier rules

- Internal IDs are ULIDs; some helpers create prefixed IDs such as `usr_`, `biz_`, and `evt_`.
- Public IDs are seven-character uppercase alphanumeric values inserted with collision retries against named PostgreSQL unique constraints.
- Only public IDs leave the API boundary.
- Provider credential plaintext is never stored. The schema stores ciphertext, wrapped data keys, KMS key ARN, and metadata.

---

## F. Async messaging and workers

```mermaid
flowchart TD
    ApiService["API service layer"] -->|"publish typed email event"| EmailQueue[("SQS email queue")]
    EmailQueue --> EmailLambda["Email Lambda<br/>process-email.lambda.ts"]
    EmailLambda --> EmailValidate["Validate event schema"]
    EmailValidate --> Render["Render React Email HTML and text"]
    Render --> Sender["Select category sender"]
    Sender --> Resend["Resend emails.send"]
    Resend --> EmailBatch["SQSBatchResponse<br/>partial failures"]

    ValidateEndpoint["POST connection /validate"] --> Decrypt["API-only decrypt subpath<br/>KMS Decrypt and AES-GCM unwrap"]
    Decrypt --> Adapter["Provider registry adapter"]
    Adapter --> Provider["Synchronous Paystack or Flutterwave validation call"]
    Provider --> Outcome["Validation outcome response"]
    Outcome --> Definitive{"Definitive provider answer?"}
    Definitive -->|"Yes"| StateUpdate["Update status and lastValidatedAt"]
    Definitive -->|"No"| NoStateChange["Preserve existing state"]
    StateUpdate --> Audit["provider_connection.validated audit"]
    NoStateChange --> Audit
```

### Email pipeline — **Implemented**

- Producers publish complete typed events; they do not hold Resend credentials.
- The event union covers email verification, password reset, business registration confirmation, business member invitation, login notification, and security notification. Current producers publish verification, reset, business-registration, and invitation events; login and security notification templates exist but have no producer call.
- Queue URLs are injected as SST config; the Resend key is a worker-only SST secret.
- The worker validates events, renders HTML and plain text, selects a category-specific sender, and sends through Resend.
- The seven-character email event ID is reused as the Resend idempotency key.
- Invalid payloads are logged and dropped. Permanent send failures are dropped; transient failures retry three times in-process with 1 s and 2 s backoff before being returned as batch item failures.
- Test-mode subjects are prefixed in non-production when an event is marked non-live.
- Raw verification/reset codes travel in SQS message bodies by design.

### Provider validation pipeline — **Implemented**

- `POST .../validate` reads the stored envelope, decrypts it in the API with the exact context `{businessId, connectionId, provider}`, and calls the same adapter used by create and rotate.
- The response is returned immediately with one outcome: `valid`, `invalid_credentials`, `provider_unavailable`, `provider_timeout`, or `credential_decryption_failed`.
- A definitive provider answer updates `status` (`active` or `disconnected`), `lastValidatedAt`, and `externalAccountId` when available. Provider outages, timeouts, and KMS failures leave credential state unchanged.
- Every attempt writes `provider_connection.validated` audit metadata containing identifiers and outcome only.
- Plaintext credentials exist transiently in API memory only. There is no validation queue, worker, job schema, retry loop, or asynchronous audit path.
- Connection create and rotate remain synchronous through the same adapter call.
- `audit_logs` currently records only provider-connection actions. Authentication, business, membership, webhook, and replay actions are not audited.

### Queue configuration — **Implemented**

| Setting | Value |
|---|---|
| Queue types | Standard SQS |
| Visibility timeout | 30 seconds |
| Receive wait time | 20 seconds |
| Message retention | 4 days |
| Batch size | 10 |
| Partial batch responses | Enabled |
| Dead-letter queue | None |

These settings apply only to `EmailProcessingQueue`. No provider-validation queue, dead-letter queue, EventBridge schedule, reconciliation Lambda, or outbox dispatcher is instantiated. An `sst.aws.Cron` ambient type exists but no cron resource is deployed.

---

## G. External provider integration and credential security

```mermaid
flowchart TD
    Client["Active-business owner or admin session"] -->|"POST credentials"| Api["Provider connection service"]
    Api --> Schema["Strict Zod schema<br/>secretKey plus optional webhookSecret"]
    Schema --> AdapterCheck{"Available adapter?"}
    AdapterCheck -->|"Paystack or Flutterwave"| LiveValidate["Synchronous provider validation call"]
    AdapterCheck -->|"Remita or BACHs"| Reject["400 connections are not enabled"]
    LiveValidate --> KmsGen["API-only encrypt subpath<br/>KMS GenerateDataKey"]
    KmsGen --> Aes["AES-256-GCM envelope<br/>businessId, connectionId, provider"]
    Aes --> Db[("provider_connections<br/>human-owned migration artifact")]
    Aes --> Audit["audit_logs<br/>metadata only"]

    Client -->|"POST validate"| ValidateEndpoint["Synchronous validation endpoint"]
    ValidateEndpoint --> Decrypt["API-only decrypt subpath<br/>KMS Decrypt and AES-GCM unwrap"]
    Decrypt --> Transient["Transient plaintext in API memory"]
    Transient --> Adapter["Paystack or Flutterwave adapter"]
    Adapter --> Result["Outcome response and audit"]
```

### Provider registry — **Implemented for Paystack and Flutterwave**

| Provider | Registry status | Adapter | Runtime behavior |
|---|---|---|---|
| Paystack | `available` | Implemented | Key prefix check, read-only `GET https://api.paystack.co/bank` credential validation, and signed inbound webhook verification. No payment API flow. |
| Flutterwave | `available` | Implemented | Key prefix check, read-only `GET https://api.flutterwave.com/v3/banks/NG` credential validation, and `verif-hash` inbound webhook verification. No payment, payout, or transaction API flow. |
| Remita | `registry_only` | None | Listed in catalog and enum; create/rotate reject with 400. |
| BACHs | `registry_only` | None | Listed in catalog and enum; create/rotate reject with 400. |

### Credential lifecycle — **Implemented**

1. An active-business owner or admin user session sends `secretKey` (and optional Paystack `webhookSecret`) to create or rotate a connection; company API keys are rejected.
2. Request is validated with strict Zod schemas; unknown fields are rejected.
3. The registry is consulted. Only `available` providers with adapters proceed.
4. The adapter validates credentials before encryption and persistence.
5. API encrypts credentials with AES-256-GCM using a data key generated by AWS KMS.
6. Encryption context binds the ciphertext to `businessId`, `connectionId`, and `provider`.
7. Ciphertext, wrapped data key, KMS key ARN, and metadata are written to `provider_connections` when the human-owned migration has been applied.
8. Audit metadata is written to `audit_logs`; credential values are never included.
9. An explicit `/validate` request decrypts the stored envelope in the API, calls the adapter, returns the outcome, and updates state only on a definitive provider answer. List/get endpoints return metadata only.

### Import-direction guard — **Implemented**

- `@payrail/provider-credentials/encrypt` and `@payrail/provider-credentials/decrypt` are API-only subpaths.
- `apps/api/src/modules/providers/provider-credential-encryptor.ts` and `provider-credential-decryptor.ts` are the only runtime factories for KMS envelope crypto.
- The email worker imports only `@payrail/email-contracts`; it has no provider credential, provider adapter, or KMS dependency.
- A regression test enforces that worker sources contain no credential-crypto imports and that API sources use only the dedicated subpaths.
- The KMS key policy grants both operations to the API role only, with identical encryption-context conditions.

### Inbound webhook ingestion — **Implemented**

- Public routes are `POST /webhooks/paystack/:environment/:publicId` and `POST /webhooks/flutterwave/:environment/:publicId`. The environment and public ID come from the provider-connection URL returned by the management API.
- `apps/api/src/routes/webhook-ingress.ts` is mounted before `express.json()`. It captures exact bytes with `express.raw()`, enforces a 1 MB body limit, and forwards only single-valued signature headers.
- `apps/api/src/modules/providers/webhook-ingestion.service.ts` resolves the connection by public ID, requires `status: "active"`, and checks that the stored provider and environment match the URL. Payload or query overrides are ignored.
- Paystack accepts the documented `Paystack-Signature: t=<unix seconds>,v1=<kid>:<hex>` header, allows multiple `v1` values for signing-secret rotation, enforces the five-minute tolerance, HMACs `t + "." + rawBody` with the whole signing secret, and compares in constant time. Legacy `x-paystack-signature` is HMAC-SHA512 of the exact raw body with the API secret key; it has no timestamp/replay protection.
- Flutterwave compares `verif-hash` directly with the encrypted `webhookSecret` in constant time. A missing secret or header fails; the API secret key is never used as a substitute.
- JSON parsing occurs only after signature verification. A verified malformed body returns `400`; no database row is written for routing, signature, credential, or parse failures.
- Verified events are inserted in a short transaction with `ON CONFLICT DO NOTHING` on `(connection_id, dedupe_key)`. The key is `eventType:providerResourceId`, with `eventType:raw:<sha256-of-exact-bytes>` when no reliable resource ID exists. Charge and refund events keep distinct types.
- A `200` acknowledgement is sent only after the insert commits. Duplicates also receive `200`. Normalization and classification run after commit as best-effort diagnostics; safe summaries are logged without raw bodies or secrets.
- Outbound delivery, outbox dispatch, replay, reconciliation, and transaction creation remain out of scope. The legacy test-only `apps/api/src/routes/webhook.ts` router and unused `errorHandler` export remain for regression coverage.

---

## H. Configuration, secrets, and validation

### Configuration sources — **Implemented**

- `@payrail/config` validates environment variables with Zod.
- `.env.example` documents local configuration categories.
- SST injects stage-specific environment values into API and worker Lambdas.
- Sensitive values are stored as SST secrets and written via `scripts/setup-sst-secret.mjs`, not committed.
- `npm run validate:config` provides non-mutating repository configuration checks.

### Current secret manifest — **Implemented**

| SST secret | Source | Consumer |
|---|---|---|
| `DatabaseUrl` | `DATABASE_URL` or GitHub `database_url` | API Lambda |
| `ResendApiKey` | `RESEND_API_KEY` or GitHub `resend_api_key` | Email worker Lambda only |

The provider KMS key and alias are created by `infrastructure/sst.config.ts` with the other stage resources and injected to the API as an alias name. They are not SST secrets.

### Notable config contracts

| Setting | Purpose |
|---|---|
| `DATABASE_URL`, `DATABASE_URL_DIRECT` | Pooled/direct PostgreSQL URLs. |
| `NODE_ENV`, `LOG_LEVEL`, `LOG_ERROR_DETAILS` | Runtime and error-detail behavior. |
| `TRUSTED_ORIGINS` | CORS allow-list. |
| `SESSION_COOKIE_NAME`, `CSRF_COOKIE_NAME`, `SESSION_MAX_AGE_DAYS`, `SESSION_IDLE_MINUTES` | Session behavior. |
| `EMAIL_VERIFICATION_TTL_MINUTES`, `PASSWORD_RESET_TTL_MINUTES` | Token lifetimes. |
| `RATE_LIMIT_WINDOW_MS`, `RATE_LIMIT_MAX`, `AUTH_RATE_LIMIT_MAX` | In-memory rate limits. |
| `EMAIL_QUEUE_URL`, `EMAIL_FROM`, `APP_BASE_URL` | Email producer/worker behavior. |
| `API_BASE_URL` | Public API origin used to generate provider webhook URLs; SST injects the deployed API URL. Required in production. |
| `PROVIDER_CREDENTIALS_KMS_KEY_ID` | Stage KMS alias for provider credential envelope encryption/decryption. |
| `STAGE_NAME` | Stage-specific behavior and email banners. |

`LOG_LEVEL` is injected but not used by a runtime log-level filter; worker logs use direct console calls with inconsistent shapes.

### Database client — **Implemented**

- Pool config parses PostgreSQL URLs without emitting the URL in errors.
- TLS is verified for non-local hosts; loopback hosts are allowed for Docker development.
- Remote connections use `max: 1`; local connections use `max: 10`.
- The Drizzle client supports both a plain database handle and transactions through the shared `Db` type.

---

## I. Infrastructure and deployment

```mermaid
flowchart TB
    Developer["Developer or GitHub Actions"] --> Wrapper["deploy-local.mjs or deploy.yml"]
    Wrapper --> Oidc["Stage-scoped GitHub OIDC role"]
    Oidc --> Sst["SST deploy<br/>root sst.config.ts plus infrastructure/sst.config.ts"]
    Sst --> HttpApi["API Gateway HTTP API<br/>$default to Express Lambda"]
    Sst --> ApiLambda["API Lambda<br/>stage memory timeout throttling"]
    Sst --> EmailLambda["Email worker Lambda<br/>SQS subscriber"]
    Sst --> EmailQueue[("SQS email queue<br/>standard with no DLQ")]
    Sst --> Secrets["SST secrets<br/>DatabaseUrl and ResendApiKey"]
    Sst --> Roles["Scoped API and worker IAM roles"]
    Sst --> Alarms["CloudWatch alarms<br/>staging and production"]
    Sst --> Logs["CloudWatch Logs<br/>stage-specific retention"]
    Sst --> Kms["SST KMS key and alias<br/>rotation and context policy"]

    HttpApi --> ApiLambda
    ApiLambda --> Database[("External PostgreSQL")]
    ApiLambda --> EmailQueue
    ApiLambda --> Kms
    EmailQueue --> EmailLambda
    EmailLambda --> Resend["Resend API"]
```

### Stages — **Implemented**

| Stage | GitHub environment | Branch | Node env | Log level | Memory | API throttle rate/burst | Reserved concurrency | Log retention | Monitoring |
|---|---|---|---|---|---|---|---|---|---|
| `dev` | `development` | `dev` | `development` | `info` | 512 MB | 25 / 50 | Unreserved | 1 week | Off |
| `staging` | `staging` | `staging` | `production` | `info` | 512 MB | 100 / 200 | 100 | 2 weeks | On |
| `production` | `production` | `main` | `production` | `warn` | 768 MB | 500 / 1000 | 200 | 1 month | On |

All stages use `eu-north-1` and 20-second API Lambda timeouts. Only `dev`, `staging`, and `production` are accepted; the legacy `prod` stage is rejected.

### IAM and KMS — **Implemented**

- GitHub Actions assumes a stage-scoped deployment role via OIDC with immutable repo/owner IDs, environment, branch, and workflow pinning.
- The deploy policy uses exact SSM paths and tightly scoped role lifecycle permissions with two isolated `iam:PassRole` statements.
- API and worker Lambdas use separate retained execution roles.
- API role has email queue-producer permissions only; worker role has email queue-consumer permissions only.
- The SST-managed provider KMS key policy grants `GenerateDataKey` and `Decrypt` to the API role only when the encryption context contains the expected keys and values.
- The worker role has no KMS permission and no provider credential dependency.
- SST secrets are managed by an idempotent setup script with local SHA-256 fingerprints, dry-run support, and production confirmation.
- AWS templates exist as repository code. The KMS key is owned by SST, not CloudFormation; no CloudFormation deployment, SST secret write, migration, seed, or SST deploy was performed during the architecture documentation work.

### Monitoring and logging — **Implemented / partial**

- Staging and production define four CloudWatch metric alarms: Lambda errors, throttles, duration, and API 5xx.
- Alarms use a 300-second period, one evaluation period, and optional SNS actions.
- API errors emit structured JSON with request ID, method, path, status, and safe error code/type. Production receives generic internal-error details.
- `LOG_ERROR_DETAILS` enables redacted diagnostics only outside production.
- Runtime log-level filtering is **Partially implemented**: `LOG_LEVEL` is configured and injected but not enforced by application code.

### CI/CD — **Implemented**

- CI runs audit, lint, typecheck, config validation, tests, migration history validation, and a production bundle build with `contents: read` only.
- Deploy workflow uses OIDC, verifies caller identity, runs manifest-driven secret setup, optionally applies migrations, deploys with SST, and emits diagnostics on failure.
- Dev and staging callers enable migrations; production callers disable them.
- Production migrations require a separate dispatch-only workflow with explicit confirmation and backup attestation.
- `run_seeds: true` fails closed because no safe seed script exists.
- Local deploy wrapper refuses unknown stages and requires explicit confirmation for production.

### Local development — **Implemented**

- `docker-compose.yml` provides PostgreSQL 17 on port 5432.
- Root npm scripts provide test, typecheck, lint, config validation, database checks, and build.
- Migration history is append-only. Agents may run `npm run db:check`, generate with `npm run db:generate`, and apply with `npm run db:migrate` only to a disposable `_test` database; prod-family databases and existing migration files remain human-owned. See `../AGENTS.md`.

---

## J. Implementation status, gaps, and maintenance

### Current status summary

| Capability | Status | Evidence/limitation |
|---|---|---|
| Express API and Lambda handler | **Implemented** | `apps/api/src/app.ts`, `handler.ts`, route tree, tests. |
| Session auth, password hashing, CSRF | **Implemented** | Auth service, middleware, session service, tests. |
| Email verification and password reset | **Implemented** | Services, typed events, worker, tests. |
| Business creation/listing/update | **Implemented** | Business service, controllers, membership checks; creation requires verified email. |
| Role-based access control | **Implemented in application** | Owner/admin/member matrix in `rbac.ts`; provider routes additionally require a user session. The role column is schema-source only and needs human migration work before deployment. |
| Provider catalog and connection CRUD | **Implemented** | Routes/services; depends on the human-owned migration artifact being applied. |
| Paystack and Flutterwave credential validation | **Implemented** | Synchronous adapter use on create, rotate, and `/validate`. |
| KMS envelope encryption split | **Implemented** | Separate API-only encrypt/decrypt subpaths, scoped key-policy grants, regression test. |
| Remita and BACHs adapters | **Planned** | Registry-only definitions; create/rotate reject them. |
| Provider validation status updates | **Implemented** | `/validate` updates status and `lastValidatedAt` only for definitive provider answers. |
| Inbound webhook ingestion | **Implemented** | Signed raw-byte acceptance, durable event insert, DB-enforced dedupe, and post-commit normalization. Outbound delivery/replay are not implemented. |
| Transaction/payment API | **Planned** | Schema only. |
| Reconciliation workers and scheduler | **Planned** | Schema and ambient cron type only. |
| Outbox dispatcher | **Planned** | Schema only. |
| Frontend/dashboard | **Planned** | No frontend app directory. |
| Dead-letter queues | **Planned** | No DLQ or redrive policy instantiated. |
| Sentry | **Planned** | No dependency or runtime code. |
| Runtime log-level filtering | **Partially implemented** | `LOG_LEVEL` is configured but not applied by code. |
| Rate limiting | **Partially implemented** | In-process `Map` only; not shared across Lambda instances. |
| Audit logging | **Partially implemented** | Only four provider-connection actions are written; auth/business/webhook/replay actions are not audited. |
| Login/security notification delivery | **Partially implemented** | Templates exist but no runtime producer publishes those events. |
| `api_keys` | **Implemented for M2 tenant use** | Company API keys can access allowed M2 routes but cannot manage provider credentials or API keys. |
| `now` / `toIso` time aliases | **Deprecated** | Explicitly marked deprecated in `packages/shared/src/time.ts`; use `nowUtc` / `toUtcIso`. |
| Legacy `prod` stage | **Deprecated** | Rejected by root SST config, stage config, and deploy validation; use `production`. |

### Known constraints and design facts

- Connection environment (`test`/`live`) is immutable after creation.
- Only one connection per business, provider, and environment is allowed by a unique index.
- `addresses.country` accepts only two-letter uppercase country codes.
- Public IDs are opaque, not time-sortable security tokens.
- Verification codes share the public-ID shape but are single-use secrets and must never be used as resource identifiers.
- Provider validation decrypts the stored envelope in API memory; logs, queues, responses, and audit rows must not include plaintext values.
- Audit metadata must contain identifiers/outcomes only; current audit `resource_id` is inconsistent (create uses the internal ID, other actions use the public ID).
- The `provider_connections` migration artifact exists but was not generated, edited or applied in this work; applying it and adding the schema-source `memberships.role` column remain human-owned.
- Business status is enforced through `authorizeTenant` with route-specific allowed states; provider credential operations require an `active` business.
- Email verification is required for business creation, not for provider-connection operations once a session exists.
- Health endpoint checks configuration and process liveness; it does not connect to PostgreSQL.

### Relationship to older documents

| Document | Role |
|---|---|
| `docs/ARCHITECTURE.md` | **Current central source of truth for implemented architecture.** |
| `docs/ARCHITECTURE_CHANGELOG.md` | Dated change/verification history for this document. |
| `payrail-architecture-and-decisions.md` | Historical planned MVP design. Contains unimplemented items; do not treat as current-state truth. |
| `docs/architecture/overview.md` | Legacy short overview. Read as background only; do not maintain it as a competing architecture source. |
| `docs/providers/*`, `docs/security/*`, `docs/runbooks/*` | Topic-specific operational detail; keep consistent with this document. |

### Maintenance rule

After every implementation iteration:

1. Re-audit affected code paths, schema source, infrastructure, tests, and docs.
2. Update this document in place — status tables, diagrams, and explanations — so it continues to describe the implemented system.
3. Add a dated entry to `docs/ARCHITECTURE_CHANGELOG.md` with verification commands and results.
4. Re-check all Mermaid diagrams for syntax and cross-check every diagram against code.
5. Run read-only validation only; never generate or apply migrations, write SST secrets, or deploy as part of documentation maintenance.
