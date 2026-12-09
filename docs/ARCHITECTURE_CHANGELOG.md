# Architecture change log

This file records dated changes to [`docs/ARCHITECTURE.md`](./ARCHITECTURE.md), the living source of truth for PayRail's implemented architecture. Each entry should state what changed, what was verified, and what was intentionally not changed.

---

## 2026-11-26 — Pending-invitation index correction

### What changed

- Removed the time-dependent `now()` expression from the schema-source partial
  unique index on `business_invitations`; the predicate is now immutable.
- Updated `inviteMember` to revoke expired pending invitations inside the same
  transaction before inserting a replacement, preserving the "one pending
  invitation per business and email" rule without relying on a mutable index
  predicate.
- Added regression tests for the immutable schema predicate and the pre-insert
  revocation.
- Documented that existing SQL migration `0002_productive_quicksilver.sql` still
  contains the invalid predicate and remains human-owned.

### What was deliberately not changed

- No migration file was generated, edited, deleted, applied, pushed, or reset.
- No `db:migrate`, `db:push`, or direct DDL was run by the agent.
- No live infrastructure or database state was changed.

### Verification

- `npm test` — 12 files, 209 tests passed.
- `npm run typecheck` — passed.
- `npm run lint` — passed.
- `npm run db:check` — passed (`Everything's fine`).
- `npm run validate:config` — passed (`Infrastructure validation passed.`).
- `npm run build` — passed (`.build/handler.mjs`, 2.9 mb).

### Human action still required

Correct the `business_invitations_pending_uq` predicate in
`0002_productive_quicksilver.sql` (or author a corrective migration if 0002 has
already been applied in any environment) before running `npm run db:migrate`.

---

## 2026-11-26 — M3 provider connection completion and access-policy correction

### What changed

- Registered a Flutterwave credential-validation adapter alongside Paystack using
  the documented `GET https://api.flutterwave.com/v3/banks/NG` probe and test/live
  key-prefix checks.
- Corrected the provider catalog descriptions so they advertise connection
  management only, not payments, transaction verification, or webhook support.
- Required an active-business owner/admin user session for every provider route
  through `authorizeTenant(..., requireSession: true)`. Company API keys, member
  sessions, and a platform-administrator flag alone are denied before credential
  handling.
- Added mocked adapter, tenant-isolation, RBAC/API-key, failure-atomicity,
  credential-context-mismatch, and OpenAPI policy tests.
- Updated `README.md`, this architecture document, provider docs, credential
  security docs, the credential runbook, the legacy overview, and OpenAPI to
  match runtime behavior. The human-owned migration artifact is now described as
  present but unapplied; the schema-source `memberships.role` column is called
  out as requiring human migration work before deployment.

### What was deliberately not changed

- No payment API, transaction verification, webhook ingestion, signature flow,
  queue, worker, scheduler, reconciliation, or outbox code was added.
- No migration was generated, edited, applied, reset, or pushed.
- No live Paystack or Flutterwave request was made; tests use injected fetch mocks.
- No commit, push, deploy, SST secret write, or infrastructure change was performed.

### Verification

- `npm test` — 12 files, 207 tests passed.
- `npm run typecheck` — passed.
- `npm run lint` — passed.
- `npm run db:check` — passed (`Everything's fine`).
- `npm run validate:config` — passed (`Infrastructure validation passed.`).
- `npm run build` — passed (`.build/handler.mjs`, 2.9 mb).

---

## 2026-11-24 — Initial code-verified architecture baseline

### What changed

- Created `docs/ARCHITECTURE.md` as the central, code-verified architecture source of truth.
- Audited the repository before documenting, including:
  - API entry points, middleware order, route tree, controllers, services, and tests;
  - Drizzle schema source, applied migration history, public-ID rules, and identity/session flows;
  - SQS publishers, email/provider workers, provider registry, Paystack adapter, and KMS envelope crypto;
  - SST configuration, stage rules, IAM roles, KMS policy, CloudFormation templates, secrets, scripts, and CI/CD workflows;
  - existing architecture and planning documents.
- Added the required sections A–J:
  - A. System scope and context
  - B. Technology stack and repository layout
  - C. API surface and request lifecycle
  - D. Authentication and session flow
  - E. Data model
  - F. Async messaging and workers
  - G. External provider integration and credential security
  - H. Configuration, secrets, and validation
  - I. Infrastructure and deployment
  - J. Implementation status, gaps, and maintenance
- Added seven Mermaid diagrams:
  1. System-wide context flowchart
  2. Backend request lifecycle flowchart
  3. Authentication/session sequence diagram
  4. Database ER diagram
  5. Async messaging and worker flowchart
  6. External provider integration and credential-security flowchart
  7. AWS infrastructure deployment diagram
- Applied explicit status labels throughout: **Implemented**, **Partially implemented**, **Planned**, and **Deprecated**.
- Recorded important current-state boundaries:
  - no frontend application exists;
  - `provider_connections` and `connection_environment` exist only in Drizzle schema source, with no generated or applied migration, and the applied `provider_name` enum is narrower than the source;
  - webhook signature verification exists but is not mounted by the production handler;
  - provider validation workers log outcomes but do not update connection status;
  - Paystack is the only provider with an adapter; Flutterwave, Remita, and BACHs are registry-only;
  - no DLQ, EventBridge schedule, reconciliation worker, outbox dispatcher, or Sentry integration is implemented.
- Created this change log.
- Added legacy-document warnings to:
  - `docs/architecture/overview.md`;
  - `payrail-architecture-and-decisions.md`.
  These documents are now explicitly background/planning material, not competing sources of truth. The legacy overview also had stale "arrives in Day 2/3/4", EventBridge Scheduler, and Next.js dashboard statements corrected or marked as planned.

### What was deliberately not changed

- No application logic, infrastructure code, dependencies, environment examples, deployment configuration, or runtime behavior was modified.
- No database migration was generated, edited, applied, reset, or pushed.
- No SST secret was written.
- No AWS deployment, live AWS call, or live Resend call was performed.
- No commit, push, pull request, or deployment was created.

### Verification

| Check | Result |
|---|---|
| `npm test` | Passed — 11 test files, 159 tests |
| `npm run typecheck` | Passed |
| `npm run lint` | Passed |
| `npm run db:check` | Passed |
| `npm run validate:config` | Passed |
| `npm run build` | Passed — production handler bundle written |
| Mermaid syntax | Passed — all 7 diagrams accepted by the Kroki Mermaid renderer |

The architecture document was cross-checked against code after drafting. Diagram paths, route names, stage values, queue behavior, KMS permissions, and schema-only status were corrected where the first draft did not match the repository. A final application-structure reconciliation added the local Express entry point, DB-unavailable guard, in-process rate-limit limitation, timing-safe webhook signature comparison, unmounted legacy routers/exports, and deprecated aliases/stage names.

---

## 2026-11-24 — Synchronous provider credential validation

### What changed

- Removed the provider-validation SQS queue, worker Lambda, publisher, job schema, job-contract tests, environment variable, SST wiring, and queue grants. The email queue and email worker remain unchanged.
- `POST /api/v1/businesses/:businessPublicId/providers/connections/:connectionPublicId/validate` now decrypts the stored envelope in the API, calls the existing provider adapter, and returns `200` with `{ connection, validation }` immediately. It no longer returns `202` or a queued message.
- Added an API-only decrypt factory using `@payrail/provider-credentials/decrypt`. KMS `GenerateDataKey` and `Decrypt` are granted to the API role only, both scoped to the exact `{ businessId, connectionId, provider }` context. The worker has no KMS or provider-credential dependency.
- Added explicit outcomes `valid`, `invalid_credentials`, `provider_unavailable`, `provider_timeout`, and `credential_decryption_failed`. Only a definitive provider answer updates `status`, `lastValidatedAt`, and any `externalAccountId`; outages, timeouts, and KMS failures are audited without invalidating stored credentials.
- Preserved synchronous validation on connection create and rotate. The Paystack adapter now applies an 8-second timeout and distinguishes provider timeouts/outages from credential rejection.
- Updated the controller, OpenAPI schema, configuration validation, dependency manifests/lockfile, tests, the architecture source of truth, provider/security/deployment/email documentation, the runbook, README, and the legacy overview. The initial architecture baseline entry remains unchanged as historical record.

### What was deliberately not changed

- No replacement queue, worker, scheduler, or other background validation mechanism was introduced.
- No email infrastructure, email event contract, Resend wiring, or email IAM grant was removed.
- No migration was generated, edited, applied, reset, or pushed. `provider_connections` remains schema-source only.
- No SST secret was written, no AWS deployment or live provider/KMS/Resend call was made, and no commit, push, or pull request was created.

### Verification

| Check | Result |
|---|---|
| `npm test` | Passed — 10 test files, 160 tests |
| `npm run typecheck` | Passed |
| `npm run lint` | Passed |
| `npm run db:check` | Passed |
| `npm run validate:config` | Passed |
| `npm run build` | Passed — production handler bundle written |
| Mermaid syntax | Passed — all 7 architecture diagrams accepted by the Kroki Mermaid renderer |
| `npm ls --workspaces --depth=0` | Passed — API has KMS but no SQS client; workers depend only on `@payrail/email-contracts`; providers has no direct dependency |

Live Paystack, AWS KMS, and Resend paths were not exercised; verification used repository tests, static checks, and local type/build tooling only.

---

## 2026-11-25 — SST-managed KMS and optional webhook secret

### What changed

- Moved the provider-credentials KMS key and alias from `infrastructure/github-oidc.yaml` into `infrastructure/sst.config.ts`, so they are created by SST alongside the email queue and other stage resources.
- The API Lambda now receives `PROVIDER_CREDENTIALS_KMS_KEY_ID` from the created alias output instead of a hand-written alias string.
- The SST key policy still grants `kms:GenerateDataKey` and `kms:Decrypt` only to the retained API role, with the exact `{ businessId, connectionId, provider }` context, ULID-shaped ID patterns, and provider allow-list. The worker role remains absent from the key policy.
- Removed the KMS key, alias, and KMS outputs from the CloudFormation role stack. The stack now owns only the OIDC deploy role and the retained API/worker execution roles.
- Confirmed and regression-tested that `webhookSecret` is optional: create works with only `secretKey`, as rotate already did. Updated the Paystack provider documentation and removed its stale async-validation limitation.
- Updated architecture, deployment, security, runbook, README, environment template, config validation, and repository tests to match SST ownership of the KMS lifecycle.
- Corrected the Pulumi `aws.kms.Alias` input from `aliasName` to `name` after the first dev deployment exposed the provider's actual contract.

### What was deliberately not changed

- No replacement background validation mechanism was introduced.
- The email queue, email worker, Resend secret, and queue IAM grants are unchanged.
- No migration was generated, edited, applied, reset, or pushed. `provider_connections` remains schema-source only.
- No SST secret was written and no commit, push, or pull request was created.
- A dev SST deployment was performed; no staging or production deployment and no live Paystack/KMS/Resend call was made.

### Verification

| Check | Result |
|---|---|
| `npm test` | Passed — 10 test files, 162 tests |
| `npm run typecheck` | Passed |
| `npm run lint` | Passed |
| `npm run db:check` | Passed |
| `npm run validate:config` | Passed |
| `npm run build` | Passed — production handler bundle written |
| Mermaid syntax | Passed — all 7 architecture diagrams accepted by the Kroki Mermaid renderer |

### Dev deployment outcome

- `npx sst deploy --stage dev` completed successfully after the alias-input correction. An earlier attempt failed while installing Lambda dependencies because npm 11 interpreted SST's `--platform`/`--os` flags as npm config and tried to build argon2 on the Windows host. A temporary local npm wrapper filtered those flags for the deploy only; no repository dependency or configuration was changed to work around it.
- Pulumi replaced the auto-generated `alias/ProviderCredentialsAlias-3c032fc` with the explicit `alias/payrail-provider-credentials-dev`, still targeting key `878e8653-71d1-4c39-809e-c6701779aaaa`. The final SST output reports `providerCredentialsAliasName: alias/payrail-provider-credentials-dev`.
- SST state shows the API Lambda `payrail-dev-PayrailHttpApiRouteBbovcaHandlerFunction-mxtuuxue` with `PROVIDER_CREDENTIALS_KMS_KEY_ID=alias/payrail-provider-credentials-dev`. The AWS MCP read was unauthorized in this session, so this wiring was verified from SST/Pulumi state and outputs rather than a fresh live AWS API read.
- Final dev permalink: `https://sst.dev/u/c93a4cd9`.

---

## 2026-11-26 — Durable inbound webhook acceptance

### What changed

- Added public `POST /webhooks/:provider/:environment/:publicId` routes for Paystack and Flutterwave, mounted before the dashboard JSON parser and authenticated only by provider signatures.
- Generated `webhookUrl` from `API_BASE_URL` and `providerConnections.publicId` in provider connection list/get/create/validate/rotate responses; SST injects the deployed API URL.
- Added provider webhook modules for raw-byte Paystack timestamped and legacy signatures, Flutterwave `verif-hash` comparison, event identity, classification, and dedupe keys.
- Persisted only verified events to `webhook_events` with exact raw bytes, a short insert transaction, `ON CONFLICT DO NOTHING` on `(connection_id, dedupe_key)`, and a `200` acknowledgement after commit. Duplicate deliveries return `200` without a second row.
- Routed normalization/classification after commit as best-effort diagnostics with safe structured logs; no provider network call, replay, outbound delivery, queue, or worker was introduced.
- Updated OpenAPI, architecture, provider, README, environment, and test documentation to match the active ingress and generated URLs.

### What was deliberately not changed

- No migration was generated, edited, applied, reset, or pushed. The applied `0000_natural_psynapse.sql` still has the earlier `webhook_events` shape; a human must author and apply the current schema-source shape before deployment.
- No live provider webhook, KMS, or database operation was performed; verification used repository tests and local static/build checks only.
- Outbound webhook delivery, outbox dispatch, replay, reconciliation, transaction creation, new providers, and payment verification APIs remain out of scope.

### Verification

| Check | Result |
|---|---|
| `npm test` | Passed — 14 test files, 245 tests |
| Targeted webhook/provider tests | Passed — 5 files, 99 tests |
| `npm run typecheck` | Passed |
| `npm run lint` | Passed |
| `npm run db:check` | Passed |
| `npm run validate:config` | Passed |
| `npm run build` | Passed — production handler bundle written |
