# Email system implementation

PayRail uses a **producer-direct typed SQS notification pattern** for email. API
and domain services build a complete typed event with `SendEmailTemplate(...)`,
publish it to one stage-scoped SQS queue, and return. A single notification
worker is the only component that renders React Email templates and calls
Resend.

All email runtime code—contracts, SQS publisher, templates, renderer, provider,
worker, and preview CLI—lives in `@payrail/email-contracts`. There are no email
shim modules in `apps/api`, `apps/workers`, or `packages/shared`.

## Goals and constraints

- **No email database outbox at all:** producers publish after the originating
  DB transaction has committed. The legacy `email_outbox` table, enum, schema
  export, and migration artifacts were removed; email delivery has no DB state.
- **One queue, one sender:** all notification types use
  `EmailProcessingQueue-<stage>`; `process-email.lambda.handler` is the only
  Lambda that talks to Resend.
- **Typed contracts:** `@payrail/email-contracts` defines the template types,
  per-template data shapes, strict Zod validation, and the `SendEmailTemplate`
  factory.
- **API isolation:** the API Lambda receives `EMAIL_QUEUE_URL` and SQS producer
  permissions only. It never receives Resend credentials and has no mail SDK.
- **Resend only:** no SMTP, Nodemailer, SendGrid, or SES client exists in the
  codebase.
- **Test mode:** non-production environments and events with `liveMode: false`
  get a `[TEST MODE]` subject prefix and in-body banner. Batches can mix live
  and test records.

## Runtime flow

```text
API/domain service
  1. commit the domain DB transaction
  2. SendEmailTemplate(type, recipients, data, options)
  3. EmailPublisher.publish(event)
        |
        v
SQS EmailProcessingQueue-<stage>  (standard queue, no DLQ)
        |
        v
process-email.lambda.handler  (re-exports @payrail/email-contracts/worker)
  4. parse and validate the full typed event with emailEventBodySchema
  5. set per-record render context, render the React Email component
  6. render HTML + plain text with @react-email/render
  7. send with Resend using eventId as the idempotency key
        |
        +-- transient failure -> 3 attempts with 1s/2s backoff
        |                      -> exhausted: batch item failure, SQS redelivery
        +-- permanent failure -> logged and dropped (no infinite retry)
```

Reliability has two layers: the in-handler retry loop and SQS redelivery via
partial batch responses. `EMAIL_QUEUE_URL` is required for producers; the worker
does not need `DATABASE_URL`.

## Package layout

All email implementation files are in `packages/email-contracts`:

| File | Purpose |
| --- | --- |
| `src/index.ts` | Template types and names, data interfaces, strict queue schema, `SendEmailTemplate`, and test-mode helpers |
| `src/publisher.ts` | SQS-backed `EmailPublisher`, cached default publisher, and test cache reset |
| `src/templates.tsx` | Shared branded layout, test-mode banner, six React Email components, and subject helpers |
| `src/worker.ts` | Resend config/provider, retries, rendering registry, handler, and record processing |
| `src/preview.ts` | Local preview CLI for rendered HTML/text/subjects |

`apps/workers` only exports the Lambda handler from
`@payrail/email-contracts/worker`. `packages/shared` no longer has an email
module. Test imports should use `@payrail/email-contracts` and
`@payrail/email-contracts/worker`.

## Queue contract

The SQS message body is the full typed event. `emailEventBodySchema` validates
the discriminated union on the worker before any rendering happens.

```ts
{
  version: 1,
  eventId: "EVT1A2B",
  templateType: "auth.password_reset",
  recipients: [
    { email: "user@example.com", firstName: "Ada" }
  ],
  data: {
    resetToken: "raw_single_use_token",
    firstName: "Ada"
  },
  liveMode: false,
  subject: "Reset your PayRail password" // optional override
}
```

- `recipients` accepts plain email strings or `{ email, firstName?, lastName? }`;
  addresses are trimmed and lowercased by the factory.
- `data` is validated with a strict per-template schema. Unknown template types
  and malformed data fail at construction time in `SendEmailTemplate`.
- `eventId` is a seven-character public ID and is used as the Resend idempotency
  key. See [`identifiers.md`](./identifiers.md).
- `liveMode` is set by producers from `NODE_ENV === "production"`.

### Security note

The complete payload travels on the queue. Verification and password-reset
tokens therefore travel in SQS messages. Treat the queue, its IAM policies, and
CloudWatch logging as sensitive: only the API producer and notification worker
may access it, and token values are never logged by application code.

## Producers

`EmailPublisher.publish(event)` is the only producer-side operation. Production
uses `createSqsEmailPublisher(queueUrl)`; tests inject a mock. If
`EMAIL_QUEUE_URL` is missing, the default publisher throws instead of silently
dropping the notification.

Publishing happens **after** the domain DB transaction commits:

| Flow | Template type | Payload |
| --- | --- | --- |
| `registerUser` | `auth.email_verification` | Raw 7-character verification code, first name |
| `requestEmailVerification` | `auth.email_verification` | Raw 7-character verification code, first name |
| `requestPasswordReset` | `auth.password_reset` | Raw 7-character reset code, first name |
| `createBusiness` | `business.registration_confirmation` | Business name, business email, environment, status |
| `inviteMember` | `business.member_invitation` | Raw single-use invitation token, business name, inviter, role, expiry |

All five pass `liveMode: env.NODE_ENV === "production"` and an explicit subject.
The API route and app factories accept an injected `EmailPublisher` for tests.
Other registered template types are available for future producers.

## Notification worker

- **Handler:** `apps/workers/src/lambda/process-email.lambda.handler`
- **Implementation:** `packages/email-contracts/src/worker.ts`
- **Provider:** `packages/email-contracts/src/worker.ts` (`createResendProvider`)
- **Env:** `NODE_ENV`, `LOG_LEVEL`, `STAGE_NAME`, `RESEND_API_KEY`, `EMAIL_FROM`,
  `APP_BASE_URL`

Behavior per SQS record:

1. `JSON.parse` plus `emailEventBodySchema.safeParse`; invalid payloads are
   logged and dropped as non-retryable.
2. `renderEmailEvent` builds the matching React Email element and renders
   HTML/plain text.
3. `EMAIL_SENDER_CATEGORY` selects the `from` address. `EMAIL_FROM`, when set,
   overrides all categories; otherwise per-category PayRail defaults are used.
4. `sendEmailWithRetry` calls Resend up to three times, sleeping 1s then 2s for
   transient failures. Permanent errors are dropped; unknown errors are
   classified by the provider wrapper.
5. For the batch, only failed message IDs are returned in `batchItemFailures`,
   so successful records in the same batch are not redelivered.

The worker has no DB client and no email database state. Everything needed to
render is in the message. Standard SQS is at-least-once; the Resend idempotency key and
single-use token checks in the API remain the safety net for duplicates.

## Test mode

`formatEmailSubjectForTestMode` adds `[TEST MODE] ` to the subject unless both
conditions hold: the producer set `liveMode: true` **and** the worker's
`NODE_ENV` is `production`. The shared layout renders the same decision as an
in-body `TestModeBanner`.

Because context is set per record before rendering, one SQS batch may contain a
mix of live and test emails. Dev events are always test mode; staging uses
`NODE_ENV=production` and therefore produces live email when `liveMode` is true.

## Templates

| Template type | Subject helper |
| --- | --- |
| `auth.email_verification` | `renderEmailVerificationSubject` |
| `auth.password_reset` | `renderPasswordResetSubject` |
| `business.registration_confirmation` | `renderBusinessRegistrationConfirmationSubject` |
| `business.member_invitation` | `renderMemberInvitationSubject` |
| `auth.login_notification` | `renderLoginNotificationSubject` |
| `auth.security_notification` | `renderSecurityNotificationSubject` |

All components are exported from `packages/email-contracts/src/templates.tsx`.
The verification and password-reset templates display the raw token inline;
there is no clickable verification/reset URL flow yet. `APP_BASE_URL` is wired
into worker configuration for future link-based templates.

## Local preview

`packages/email-contracts/src/preview.ts` renders the same templates with sample
data. It performs no email sends and needs no AWS, database, or Resend access.

```powershell
npm run email:preview -- --list                       # list template file names
npm run email:preview -- password-reset               # render one template
npm run email:preview -- --all                        # render all templates
npm run email:preview -- --all --out-dir ./previews   # custom output directory
npm run email:dev                                     # render all, then serve on :8920
npm run email:preview -- --serve --port 4000          # serve an existing output dir
```

File mode writes `<template>.html`, `<template>.txt`, and
`<template>.subject.txt` to `email-previews/` by default. Server mode serves
those files from the output directory.

## Infrastructure

Defined in `infrastructure/sst.config.ts` and `infrastructure/github-oidc.yaml`:

- **`EmailProcessingQueue`**: standard SQS queue with physical name
  `EmailProcessingQueue-<stage>`, 30-second visibility timeout, 4-day message
  retention, and **no DLQ** (per the target design).
- **Notification worker subscription**: `size: 10`, `partialResponses: true`,
  `ReportBatchItemFailures`, 5-second batching window, 10-second timeout,
  `nodejs22.x`. Env includes `RESEND_API_KEY`, `STAGE_NAME`, `EMAIL_FROM`, and
  `APP_BASE_URL`; no `DATABASE_URL` and no native DB packages.
- **API Lambda**: `EMAIL_QUEUE_URL: emailQueue.url` and SQS producer
  permissions. No Resend secret.
- **Split execution roles:** when an explicit role is supplied, SST ignores
  function-level `permissions`. The retained
  `payrail-api-execution-<environment>` role grants stage-scoped producer
  actions and `payrail-worker-execution-<environment>` grants consumer actions on
  `EmailProcessingQueue-${SSTStage}`. The worker role has no provider credential
  or KMS permission; provider validation is synchronous in the API.
- **Outputs:** `apiUrl` and `emailQueueUrl`.
- **Deploy workflow:** `.github/workflows/deploy.yml` passes `EMAIL_FROM` and
  `APP_BASE_URL` from GitHub variables. `ResendApiKey` remains an SST secret;
  the API never receives it.
- **SST typings:** `sst-env.d.ts` declares `EmailProcessingQueue`,
  `ResendApiKey`, `DatabaseUrl`, and `PayrailHttpApi`.

## Tests and verification

`tests/email.test.ts` covers typed contracts, normalised recipients, rendering
for all six templates, category senders, test mode, retries/backoff, permanent
failures, exhausted retries, partial batch failures, invalid payloads, and SQS
publishing. `tests/auth-lifecycle.test.ts` verifies that the three auth
producers publish complete typed events directly, and
`tests/repository.test.ts` guards the queue/IAM/deploy wiring and the single
email package.

Required local checks:

```powershell
npm test
npm run typecheck
npm run lint
npm run db:check
```

## Limitations and follow-up

- The email queue has no DLQ; exhausted in-handler retries rely on SQS
  redelivery until message retention expires.
- Raw reset and verification codes are present in queue messages by design;
  queue access and logging must stay tightly controlled. Codes are
  seven-character alphanumeric values, so short TTLs, single-use enforcement,
  and rate limits are required.
- Delivery is at-least-once. Resend idempotency keys reduce duplicate sends but
  do not replace single-use token enforcement.
- No live AWS deployment, SST secret write, or real Resend send was performed as
  part of this refactor. Validate against an approved environment before
  deployment.
