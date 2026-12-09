# Payrail --- Architecture and Implementation Decisions

> [!WARNING]
> This document is a historical MVP design and planning record, not a description of the implemented system. Several items below are planned only. The current code-verified source of truth is [`docs/ARCHITECTURE.md`](./docs/ARCHITECTURE.md).

**Status:** MVP architecture baseline\
**Target timeline:** 14 days\
**Primary objective:** Build a portfolio-quality, multi-provider payment
reliability layer for Nigerian/African businesses.

------------------------------------------------------------------------

## 1. Product definition

Payrail is a developer-facing payment reliability layer that sits
between payment gateways and business applications.

A business connects one or more payment-provider accounts to Payrail.
Payrail receives provider webhooks, verifies their authenticity, stores
and deduplicates events, verifies important transaction details with the
provider, normalizes provider-specific payloads, and reliably delivers
standardized events to the business.

Payrail also periodically fetches transactions from connected gateways
and compares them with the webhook events Payrail has received. This
detects missing webhook notifications and other discrepancies in
Payrail's gateway-event coverage.

### Core value proposition

**Integrate once to receive normalized, verified, reliably delivered
payment events from multiple payment providers.**

### Explicit MVP boundaries

  -----------------------------------------------------------------------
  Capability                          MVP decision
  ----------------------------------- -----------------------------------
  Multiple providers per business     Yes

  Multiple accounts per business,     Yes
  including multiple accounts for one 
  provider                            

  Paystack                            Yes

  Flutterwave                         Yes

  Provider webhook ingestion          Yes

  Provider-specific signature         Yes
  verification                        

  Transaction verification through    Yes
  provider APIs                       

  Unified event normalization         Yes

  Idempotent processing               Yes

  Asynchronous delivery               Yes

  Retry with backoff                  Yes

  Dead-letter handling                Yes

  Manual event replay                 Yes

  Gateway-to-Payrail reconciliation   Yes

  Dashboard                           Basic MVP

  Payment initiation                  No

  Payment routing or intelligent      No
  failover                            

  Holding or moving funds             No

  Refund initiation                   No

  Settlement accounting               No

  Full reconciliation against a       Deferred
  business's internal ledger          
  -----------------------------------------------------------------------

Payrail is a **payment reliability layer**, not a payment processor or
full payment orchestrator in this MVP. It does not choose which provider
processes a payment.

------------------------------------------------------------------------

## 2. Confirmed technology decisions

The frontend and backend are separate applications. Next.js and Express
are not alternatives.

  -----------------------------------------------------------------------
  Layer                   Selected technology     Responsibility
  ----------------------- ----------------------- -----------------------
  Language                TypeScript              Application language

  Runtime                 Node.js                 JavaScript runtime

  Backend API             Express.js              REST API, routing and
                                                  middleware

  Backend execution       AWS Lambda              Runs API handlers and
                                                  background workers

  API ingress             Amazon API Gateway      Exposes HTTP API and
                                                  routes requests to
                                                  Lambda

  Infrastructure          SST                     Defines and deploys AWS
                                                  infrastructure

  Database                Neon PostgreSQL         Persistent application
                                                  data

  ORM                     Drizzle ORM             Typed database access
                                                  and migrations

  Queue                   Amazon SQS              Asynchronous event
                                                  processing and delivery

  Dead-letter queue       Amazon SQS DLQ          Holds messages that
                                                  exhaust retries

  Scheduling              Amazon EventBridge      Starts periodic
                          Scheduler               reconciliation jobs

  Encryption              AWS KMS                 Protects encryption
                                                  keys and supports
                                                  envelope encryption

  Dashboard               Next.js                 Web application for
                                                  business users

  Dashboard styling       Tailwind CSS +          UI components and
                          shadcn/ui               styling

  Validation              Zod                     Runtime input and
                                                  schema validation

  Testing                 Vitest                  Unit and integration
                                                  tests

  API specification       OpenAPI                 API documentation

  Error monitoring        Sentry                  Application error
                                                  monitoring
  -----------------------------------------------------------------------

### Execution model

-   Express is the backend HTTP framework.
-   Node.js is the runtime.
-   AWS Lambda is where the Express API handler and worker handlers
    execute.
-   API Gateway exposes the HTTP API and invokes the API Lambda.
-   SQS triggers background Lambda workers.
-   EventBridge Scheduler invokes reconciliation jobs.
-   Next.js is a separate dashboard application.

Do not describe the backend as "Next.js or Express." The selected
backend is **Express.js on Node.js, deployed to AWS Lambda**.

### Deliberately excluded infrastructure

Do not add Kubernetes, Redis, a microservice cluster, or a separate
server fleet for the MVP. The system is a modular monolith with
independently executed Lambda handlers and queue workers.

------------------------------------------------------------------------

## 3. High-level architecture

``` mermaid
flowchart TD
    B[Business Applications] -->|REST API| GW[API Gateway]
    GW --> API[Express API on AWS Lambda]

    PS[Paystack] -->|Provider webhook| WH[Webhook endpoints]
    FW[Flutterwave] -->|Provider webhook| WH
    WH --> API

    API --> DB[(Neon PostgreSQL)]
    API --> OUTBOX[Transactional outbox]

    OUTBOX --> DISP[Outbox dispatcher]
    DISP --> SQS[Amazon SQS]
    SQS --> WORKER[Lambda processing and delivery workers]

    WORKER --> DB
    WORKER --> PSAPI[Paystack API]
    WORKER --> FWAPI[Flutterwave API]
    WORKER -->|Signed normalized events| CUSTOMER[Business webhook endpoints]

    SCHED[EventBridge Scheduler] --> RECON[Reconciliation Lambda]
    RECON --> PSAPI
    RECON --> FWAPI
    RECON --> DB

    DB --> DASH[Next.js Dashboard]
    API --> DASH
    KMS[AWS KMS] --> API
    KMS --> WORKER
```

### Architectural style

Use a **modular monolith**:

-   One repository.
-   Shared domain packages.
-   One primary PostgreSQL database.
-   Separate deployment entry points for API, workers and scheduled
    jobs.
-   Provider integrations isolated behind adapters.
-   Queue-driven asynchronous work.

Packages are code boundaries, not necessarily independently deployed
services.

------------------------------------------------------------------------

## 4. Main system flows

### 4.1 Provider webhook ingestion

Each connected provider account has a provider-specific webhook URL.

``` text
Paystack / Flutterwave
          |
          v
POST /webhooks/:provider/:accountId
          |
          v
Resolve provider account and business
          |
          v
Read raw request body and headers
          |
          v
Verify provider-specific signature
          |
      +---+---+
      |       |
   Invalid   Valid
      |       |
   Reject   Persist event
              |
              v
      Deduplicate with DB constraints
              |
              v
      Create outbox record in same DB transaction
              |
              v
      Acknowledge provider webhook
              |
              v
      Outbox dispatcher publishes to SQS
```

Implementation requirements:

1.  Preserve the exact raw request body for signature verification.
2.  Resolve the provider account using the account ID in the webhook
    route.
3.  Ensure the provider account belongs to the expected business.
4.  Verify the signature using the provider's current documented
    mechanism.
5.  Persist the original payload and relevant safe metadata.
6.  Enforce idempotency with database unique constraints.
7.  Persist the event and outbox record in one database transaction.
8.  Return a success acknowledgement only after durable persistence.
9.  Do not make slow transaction-verification API calls inside the
    webhook request handler.

Invalid signatures must not enter the event-processing pipeline.

### 4.2 Transactional outbox

PostgreSQL and SQS do not share a normal atomic transaction. Avoid the
failure case where an event is committed to PostgreSQL but never
published to SQS.

Use the transactional outbox pattern:

1.  Insert the webhook event.
2.  Insert an outbox message in the same PostgreSQL transaction.
3.  A dispatcher reads unpublished outbox records.
4.  The dispatcher publishes the message to SQS.
5.  Mark the outbox record as published after successful publication.
6.  If publishing fails, retry publishing later.

The dispatcher must tolerate publishing a message more than once.
Workers must be idempotent.

### 4.3 Processing, verification and delivery

``` text
SQS message
    |
    v
Load persisted event
    |
    v
Resolve provider adapter and credentials
    |
    v
Verify transaction with provider API
    |
    v
Normalize into Payrail event contract
    |
    v
Create or update delivery job
    |
    v
Sign outgoing event
    |
    v
POST to business endpoint
    |
    +---- 2xx response ----> Mark delivery successful
    |
    +---- timeout / failure -> Retry with backoff
                                  |
                                  +--> Retry succeeds
                                  |
                                  +--> Exhausted -> DLQ
```

Important semantics:

-   A successful delivery means the receiving endpoint returned an
    accepted HTTP response. It does not prove that the business
    committed its own database transaction.
-   Delivery is **at least once**, not exactly once.
-   A business must deduplicate using the stable Payrail event ID.
-   Retries of one logical event retain the same event ID and payload.
-   Each attempt is recorded separately.
-   A replay creates a new delivery attempt for the existing event; it
    must not create a new payment transaction.

### 4.4 Reconciliation

MVP reconciliation is **gateway-to-Payrail reconciliation**, not full
accounting reconciliation against the business's internal database.

``` text
EventBridge Scheduler
        |
        v
Reconciliation Lambda
        |
        v
Load connected provider accounts
        |
        v
Fetch gateway transactions for a time window
        |
        v
Handle pagination and provider rate limits
        |
        v
Compare gateway transactions with Payrail records
        |
        v
Verify missing or suspicious transactions
        |
        v
Create reconciliation issues
        |
        v
Schedule recovery for verified missing events
```

Example:

  -----------------------------------------------------------------------
  Gateway record          Payrail record          Outcome
  ----------------------- ----------------------- -----------------------
  Transaction A:          Event A received and    Matched
  successful              verified                

  Transaction B:          No corresponding event  Missing webhook
  successful                                      candidate

  Transaction C:          Event C received but    Needs verification
  successful              not verified            

  Transaction D:          Stored transaction      Discrepancy
  successful              differs                 
  -----------------------------------------------------------------------

Reconciliation requirements:

-   Use provider transaction IDs and references as matching keys where
    available.
-   Scope all matching to the correct provider account.
-   Use overlapping time windows to catch delayed or eventually
    consistent gateway records.
-   Persist a per-account watermark/cursor.
-   Handle pagination, API limits and transient errors.
-   Make reconciliation runs and issue creation idempotent.
-   Verify candidate transactions before creating recovery events.
-   Route verified recovery events through the same normal processing
    and delivery pipeline.
-   Never blindly replay every gateway transaction returned by a listing
    API.

A missing webhook can be detected without asking the business to send
its own payment records.

**Limitation:** This does not prove that the business's internal ledger
or database is correct. Full business-ledger reconciliation would
require the business to supply its records through an API, batch upload
or other integration. That is deferred.

------------------------------------------------------------------------

## 5. Provider adapter architecture

Provider-specific behaviour must remain inside provider adapters. The
core event engine must not contain Paystack-specific or
Flutterwave-specific logic.

Suggested provider package:

``` text
packages/providers/
├── contracts/
│   ├── payment-provider.ts
│   ├── provider-credentials.ts
│   ├── webhook.types.ts
│   └── transaction.types.ts
├── paystack/
│   ├── paystack.adapter.ts
│   ├── paystack.webhook.ts
│   ├── paystack.client.ts
│   └── paystack.mapper.ts
├── flutterwave/
│   ├── flutterwave.adapter.ts
│   ├── flutterwave.webhook.ts
│   ├── flutterwave.client.ts
│   └── flutterwave.mapper.ts
└── provider-registry.ts
```

Illustrative provider contract:

``` typescript
interface PaymentProvider {
  verifyWebhook(input: {
    headers: Record<string, string>;
    rawBody: Buffer;
    credentials: ProviderCredentials;
  }): Promise<boolean>;

  verifyTransaction(input: {
    reference: string;
    credentials: ProviderCredentials;
  }): Promise<VerifiedTransaction>;

  normalizeWebhook(input: {
    headers: Record<string, string>;
    body: unknown;
  }): NormalizedPaymentEvent;

  fetchTransactions(input: {
    from: Date;
    to: Date;
    cursor?: string;
    credentials: ProviderCredentials;
  }): Promise<GatewayTransactionPage>;
}
```

The exact contract can be refined during implementation to account for
provider-specific pagination, event IDs, verification identifiers and
webhook formats.

### Provider-specific verification

Do not assume providers use the same signature scheme or header.

-   **Paystack:** supports HMAC-SHA512 signature verification. Its
    current documentation also describes timestamped signatures and a
    legacy signature header. Implement the configured/current signing
    mode based on the selected integration and official documentation.
-   **Flutterwave:** current webhook documentation describes the
    `flutterwave-signature` HMAC-SHA256 mechanism. Older integrations
    may use `verif-hash`; choose and test the intended integration
    version explicitly.

Always verify critical transaction details with the provider API before
treating a payment as successful. Provider event formats and
authentication requirements must be confirmed against the current
official documentation during implementation.

------------------------------------------------------------------------

## 6. Unified event contract

Businesses should receive one stable event format regardless of which
provider generated the webhook.

Example:

``` json
{
  "id": "EVT1A2B",
  "type": "payment.succeeded",
  "created_at": "2026-11-18T10:30:00Z",
  "provider": {
    "name": "paystack",
    "account_id": "PACC123"
  },
  "data": {
    "transaction_id": "TXN1234",
    "reference": "ORDER_001",
    "amount": 50000,
    "currency": "NGN",
    "status": "successful"
  }
}
```

The contract must also define:

-   Stable public event IDs in the seven-character alphanumeric format. Internal ULID keys stay in the database and are never exposed; see [`docs/identifiers.md`](./docs/identifiers.md).
-   Event type naming and versioning.
-   Amount representation and currency precision.
-   Provider transaction ID and merchant reference.
-   Provider account identity.
-   Original provider event ID where available.
-   Event occurrence time and Payrail receipt time.
-   Verification status.
-   Safe access to the original provider payload where needed.

Use integer minor units for monetary amounts where appropriate, with
explicit currency precision. Never use floating-point arithmetic for
financial comparisons.

### Outgoing delivery headers

``` http
X-Payrail-Event-Id: EVT1A2B
X-Payrail-Timestamp: 1731925800
X-Payrail-Signature: ...
```

Sign the timestamp and exact serialized outgoing payload using
HMAC-SHA256. Define a verification tolerance and document signature
rotation.

------------------------------------------------------------------------

## 7. Database design

Database: Neon PostgreSQL. ORM: Drizzle.

Initial entities:

  -----------------------------------------------------------------------
  Table                               Responsibility
  ----------------------------------- -----------------------------------
  `businesses`                        Tenant/business accounts

  `addresses`                         Reusable standard postal addresses (user or business owner)

  `users`                             Dashboard users

  `api_keys`                          Business API authentication

  `provider_accounts`                 Connected provider accounts and
                                      encrypted credentials

  `webhook_endpoints`                 Business delivery destinations

  `payment_transactions`              Canonical gateway transaction
                                      records

  `webhook_events`                    Immutable incoming webhook records

  `delivery_attempts`                 Per-attempt delivery history

  `outbox_messages`                   Reliable queue publishing

  `reconciliation_runs`               Reconciliation execution history

  `reconciliation_issues`             Detected discrepancies

  `audit_logs`                        Security-sensitive actions
  -----------------------------------------------------------------------

Conceptual relationships:

``` mermaid
erDiagram
    businesses ||--o{ users : has
    businesses ||--o{ api_keys : owns
    businesses ||--o{ provider_accounts : connects
    businesses ||--o{ webhook_endpoints : configures
    provider_accounts ||--o{ payment_transactions : records
    provider_accounts ||--o{ webhook_events : receives
    webhook_events ||--o{ delivery_attempts : has
    webhook_endpoints ||--o{ delivery_attempts : receives
    businesses ||--o{ reconciliation_runs : owns
    reconciliation_runs ||--o{ reconciliation_issues : detects
    webhook_events ||--o{ outbox_messages : schedules
```

### Database integrity requirements

-   Every business-owned record has a business ownership scope, directly
    or through a parent relation.
-   Unique provider event identity within the relevant provider account.
-   Unique transaction identity within the relevant provider account.
-   Unique outbox message identity.
-   Database constraints enforce idempotency; application-level checks
    alone are insufficient.
-   Store delivery attempts as append-only history rather than
    overwriting previous attempts.
-   Store amounts as integer minor units where appropriate.
-   Store timestamps consistently in UTC.
-   Preserve original webhook payloads with retention and sensitive-data
    controls.
-   Use explicit transaction boundaries for event and outbox
    persistence.

------------------------------------------------------------------------

## 8. API design

### Business and provider configuration

  Method     Endpoint                      Purpose
  ---------- ----------------------------- ------------------------------
  `POST`     `/v1/businesses`              Register a business (accepts optional `address`)
  `POST`     `/v1/provider-accounts`       Connect a provider account
  `GET`      `/v1/provider-accounts`       List connected accounts
  `GET`      `/v1/provider-accounts/:id`   View account configuration
  `DELETE`   `/v1/provider-accounts/:id`   Disconnect an account
  `POST`     `/v1/webhook-endpoints`       Register a delivery endpoint
  `GET`      `/v1/webhook-endpoints`       List delivery endpoints

### Provider webhook ingress

``` http
POST /webhooks/paystack/:accountId
POST /webhooks/flutterwave/:accountId
```

These are public provider callback endpoints. Authenticate incoming
requests using the appropriate provider-specific signature mechanism,
not a business API key.

### Event and delivery management

  Method   Endpoint                  Purpose
  -------- ------------------------- ----------------------
  `GET`    `/v1/events`              List incoming events
  `GET`    `/v1/events/:id`          Event details
  `POST`   `/v1/events/:id/replay`   Replay delivery
  `GET`    `/v1/deliveries`          Delivery history
  `GET`    `/v1/deliveries/:id`      Delivery details

### Reconciliation

  Method   Endpoint                          Purpose
  -------- --------------------------------- ----------------------------
  `POST`   `/v1/reconciliation-runs`         Start a reconciliation run
  `GET`    `/v1/reconciliation-runs`         List runs
  `GET`    `/v1/reconciliation-issues`       List discrepancies
  `GET`    `/v1/reconciliation-issues/:id`   Issue details

All management endpoints require business authentication and
tenant-scoped authorization.

------------------------------------------------------------------------

## 9. Security requirements

Payrail handles gateway credentials and financial transaction metadata.
Security is a core requirement even though Payrail does not hold funds.

  -----------------------------------------------------------------------
  Area                                Requirement
  ----------------------------------- -----------------------------------
  Gateway credentials                 Envelope encryption with AWS KMS

  API keys                            Store hashes, never plaintext

  Incoming webhooks                   Provider-specific signature
                                      verification

  Outgoing webhooks                   HMAC-signed payloads

  Idempotency                         Database unique constraints

  Tenant isolation                    Business-scoped authorization and
                                      queries

  Logs                                Never log secret keys or
                                      unnecessary sensitive payload data

  Transport                           HTTPS

  Dashboard                           Authentication and role-based
                                      authorization

  Auditability                        Record credential changes, endpoint
                                      changes and replay actions

  Retention                           Define payload and transaction-data
                                      retention policies
  -----------------------------------------------------------------------

### Outbound webhook SSRF protection

Customer-controlled delivery URLs are an SSRF risk.

Implement:

-   HTTPS-only destinations in production.
-   Reject localhost, private, loopback, link-local, multicast and
    reserved IP ranges.
-   Validate DNS resolution and the actual destination IP at connection
    time.
-   Defend against DNS rebinding.
-   Disable redirects or validate every redirect destination.
-   Apply strict connection and response timeouts.
-   Restrict response and request body sizes.
-   Apply network-level egress protections where possible.

Also validate webhook payload sizes and rate-limit public ingress and
management APIs.

------------------------------------------------------------------------

## 10. Repository structure

Use a TypeScript monorepo with domain-oriented packages.

``` text
payrail/
├── apps/
│   ├── api/
│   │   └── src/
│   │       ├── routes/
│   │       ├── middleware/
│   │       ├── handlers/
│   │       └── app.ts
│   ├── workers/
│   │   └── src/
│   │       ├── outbox/
│   │       ├── ingestion/
│   │       ├── delivery/
│   │       └── reconciliation/
│   └── dashboard/
│
├── packages/
│   ├── providers/
│   ├── events/
│   ├── database/
│   ├── queues/
│   ├── security/
│   ├── delivery/
│   ├── reconciliation/
│   ├── config/
│   └── shared/
│
├── infrastructure/
│   └── sst.config.ts
│
├── tests/
│   ├── unit/
│   ├── integration/
│   └── e2e/
│
├── docs/
│   ├── architecture/
│   ├── security/
│   └── api/
│
├── package.json
└── README.md
```

Do not make every package an independently deployed microservice. Keep
deployment boundaries limited to the API, workers, scheduled jobs and
dashboard as appropriate.

------------------------------------------------------------------------

## 11. Testing strategy

The project must test failure cases, not just happy paths.

  -----------------------------------------------------------------------
  Scenario                            Expected result
  ----------------------------------- -----------------------------------
  Invalid provider signature          Reject; do not persist as trusted
                                      event

  Duplicate provider webhook          No duplicate logical event

  Concurrent duplicate webhooks       Database constraint permits one
                                      logical event

  Database unavailable                Do not acknowledge successful
                                      durable ingestion

  Outbox publish failure              Outbox record remains eligible for
                                      retry

  SQS delivers a message twice        Idempotent worker processing

  Provider verification fails         Do not mark payment successful

  Customer endpoint returns 500       Retry

  Customer endpoint times out         Retry

  Retry attempts exhausted            Message enters DLQ

  Manual replay                       New delivery attempt for the same
                                      event

  Cross-tenant resource access        Denied

  Missing gateway webhook             Reconciliation issue created

  Gateway API rate limit              Backoff and resume

  Malicious delivery URL              Rejected by SSRF controls
  -----------------------------------------------------------------------

SQS standard queues provide at-least-once delivery, not exactly-once
execution. The database and worker logic must tolerate duplicate
messages.

------------------------------------------------------------------------

## 12. Fourteen-day implementation plan

The deadline is aggressive. Prioritize a correct backend over dashboard
polish.

### Week 1 --- Core payment reliability engine

  -----------------------------------------------------------------------
  Day                     Work                    Completion gate
  ----------------------- ----------------------- -----------------------
  1                       Monorepo, TypeScript,   API starts and
                          Express, SST, Neon,     migrations run
                          Drizzle, migrations,    
                          Vitest                  

  2                       Businesses, API keys,   Two businesses are
                          provider accounts,      isolated
                          encrypted credentials,  
                          tenant isolation        

  3                       Provider contracts,     Both adapters satisfy
                          registry, Paystack      defined contracts
                          adapter, Flutterwave    
                          adapter skeleton        

  4                       Provider webhook        Both providers can
                          endpoints, raw-body     submit authenticated
                          verification, event     events
                          persistence,            
                          deduplication           

  5                       Unified event schema,   Both providers produce
                          provider mapping,       the same event contract
                          transaction             
                          verification            

  6                       SQS, transactional      Persisted events
                          outbox, dispatcher,     reliably reach the
                          workers, DLQ            queue

  7                       Signed customer         Failed delivery
                          delivery, retries,      recovers correctly
                          delivery history and    
                          replay                  
  -----------------------------------------------------------------------

### Week 2 --- Reconciliation, dashboard and deployment

  -----------------------------------------------------------------------
  Day                     Work                    Completion gate
  ----------------------- ----------------------- -----------------------
  8                       Fetch transactions from Both adapters retrieve
                          both gateways;          transaction pages
                          pagination and rate     
                          limits                  

  9                       Match records, detect   Simulated missing
                          missing events, verify  webhook is detected
                          candidates, recovery    

  10                      Event, delivery and     Core workflows
                          reconciliation APIs;    accessible through
                          OpenAPI docs            documented APIs

  11                      Dashboard               Dashboard data APIs
                          authentication and      work
                          backend statistics      

  12                      Next.js dashboard:      Basic dashboard usable
                          overview, providers,    
                          events, deliveries and  
                          issues                  

  13                      AWS deployment, test    Deployed flow works
                          gateway accounts,       
                          end-to-end and failure  
                          testing                 

  14                      Architecture docs,      Portfolio-ready
                          security docs, database repository
                          diagram, README and     
                          demo                    
  -----------------------------------------------------------------------

If time becomes constrained, preserve the reliability engine and cut
dashboard scope first.

------------------------------------------------------------------------

## 13. Milestones and acceptance gates

  -----------------------------------------------------------------------
  Milestone               Scope                   Completion condition
  ----------------------- ----------------------- -----------------------
  M1                      Foundation              Project, database and
                                                  infrastructure work

  M2                      Provider abstraction    Paystack and
                                                  Flutterwave adapters
                                                  satisfy contracts

  M3                      Ingestion               Secure webhook
                                                  ingestion and
                                                  deduplication work

  M4                      Event engine            Verification and
                                                  normalization work

  M5                      Delivery                Outbox, SQS, retries,
                                                  DLQ and replay work

  M6                      Reconciliation          Missing gateway
                                                  notifications are
                                                  detected and
                                                  recoverable

  M7                      Dashboard               Events, deliveries and
                                                  issues are visible

  M8                      Portfolio demo          Deployed application
                                                  and failure scenarios
                                                  are documented
  -----------------------------------------------------------------------

Do not advance a milestone just because the code compiles. Require tests
and a working demonstration of its acceptance criteria.

------------------------------------------------------------------------

## 14. Portfolio demonstration

The final demo should show:

1.  A Paystack test payment generating a webhook.
2.  A Flutterwave test payment generating a webhook.
3.  Both events being normalized into the same Payrail contract.
4.  A duplicate webhook being safely ignored.
5.  A business endpoint being taken offline.
6.  Payrail retrying delivery and recording attempts.
7.  The endpoint coming back online and receiving the event.
8.  A deliberately missing webhook being detected through
    reconciliation.
9.  A verified recovery event entering the normal delivery pipeline.
10. The dashboard showing event history, failures and reconciliation
    issues.

The README should lead with the architecture diagram, key engineering
decisions, setup instructions, test instructions and a short
failure-recovery demo.

------------------------------------------------------------------------

## 15. Deferred features

Do not add these during the 14-day MVP unless the core acceptance
criteria are already complete:

-   Intelligent payment routing.
-   Automatic provider failover for payment initiation.
-   Payment initiation APIs.
-   Split payments.
-   Refund initiation.
-   Settlement accounting.
-   Full business-ledger reconciliation.
-   More payment providers.
-   Kubernetes or microservices.
-   Complex analytics.

The provider adapter architecture should make future providers
straightforward to add without building them now.

------------------------------------------------------------------------

## 16. Official documentation to use during implementation

Always verify provider-specific behaviour against current official
documentation rather than relying on assumptions or old tutorials.

-   Paystack API documentation: https://paystack.com/docs/api/
-   Paystack webhooks: https://paystack.com/docs/payments/webhooks/
-   Paystack transaction API: https://paystack.com/docs/api/transaction/
-   Flutterwave API documentation:
    https://developer.flutterwave.com/docs
-   Flutterwave webhooks:
    https://developer.flutterwave.com/docs/webhooks
-   AWS Lambda: https://docs.aws.amazon.com/lambda/
-   Amazon SQS:
    https://docs.aws.amazon.com/AWSSimpleQueueService/latest/SQSDeveloperGuide/welcome.html
-   Amazon EventBridge Scheduler:
    https://docs.aws.amazon.com/scheduler/latest/UserGuide/what-is-scheduler.html
-   AWS KMS:
    https://docs.aws.amazon.com/kms/latest/developerguide/overview.html
-   SST documentation: https://sst.dev/docs/
-   Neon documentation: https://neon.tech/docs
-   Drizzle ORM: https://orm.drizzle.team/docs/overview
-   Express documentation: https://expressjs.com/
-   Next.js documentation: https://nextjs.org/docs

------------------------------------------------------------------------

## 17. Final locked decisions

1.  Product: Payrail, a multi-provider payment reliability layer.
2.  Initial providers: Paystack and Flutterwave.
3.  Backend: Express.js on Node.js, written in TypeScript.
4.  Backend deployment: AWS Lambda.
5.  HTTP ingress: Amazon API Gateway.
6.  Infrastructure framework: SST.
7.  Database: Neon PostgreSQL.
8.  ORM: Drizzle.
9.  Queue and DLQ: Amazon SQS.
10. Scheduled reconciliation: EventBridge Scheduler.
11. Encryption: AWS KMS.
12. Dashboard: separate Next.js application using Tailwind CSS and
    shadcn/ui.
13. Architecture: modular monolith with independently executed API,
    worker and scheduled-job handlers.
14. Delivery semantics: at-least-once with idempotency.
15. Reliability pattern: transactional outbox.
16. Reconciliation scope: gateway transactions compared with Payrail's
    received events.
17. Timeline: 14 days, with core backend reliability prioritized over UI
    polish.
18. No payment initiation, fund custody, routing or refunds in the MVP.

**The immediate next task is Day 1 only:** initialize the repository,
configure Express and SST for Lambda, connect Neon through Drizzle,
create the initial migrations, and establish the test setup. Do not
implement later milestones until the foundation is verified.
