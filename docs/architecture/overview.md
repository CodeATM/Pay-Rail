# Architecture overview

> [!WARNING]
> This is a legacy background overview and is not the central architecture source of truth. Some statements below describe planned work rather than implemented behavior. Use [`docs/ARCHITECTURE.md`](../ARCHITECTURE.md) for the current, code-verified architecture.

## Execution model

- Express.js runs on Node.js and is deployed as an AWS Lambda function.
- Amazon API Gateway HTTP API is the only public HTTP ingress for the API.
- Background handlers live in `apps/workers` and are triggered by SQS.
  EventBridge Scheduler is planned but not implemented. Email uses a
  producer-direct typed SQS pattern: API services publish complete events to
  `EmailProcessingQueue-<stage>`, and one notification worker renders React
  Email templates and sends via Resend; see [`docs/email.md`](../email.md).
- A dashboard is planned, but no frontend application currently exists.

## Modularity

The repository is a modular monolith. Packages are code boundaries, not
independently deployed services:

| Package | Boundary |
| --- | --- |
| `@payrail/config` | Environment parsing and validation |
| `@payrail/email-contracts` | All email runtime code: typed events, SQS publisher, templates, renderer, Resend worker, and preview CLI |
| `@payrail/shared` | Domain-neutral IDs, errors, time/money helpers, and reusable address schema |
| `@payrail/database` | Drizzle schema, connection factory and migrations |
| Provider packages | Implemented registry, Paystack and Flutterwave validation adapters, and split KMS envelope crypto; Remita and BACHs adapters are planned |

## Identifier format

- Internal database keys are ULIDs and are never returned by the API.
- External identifiers are unique seven-character alphanumeric public IDs.
- Authorization resolves a public ID to its internal key, then uses the
  internal key for membership checks and all relationships.
- Full rules and the table inventory are in [`../identifiers.md`](../identifiers.md).

## Data integrity decisions

- Every business-owned table carries `business_id` directly, so tenant-scoped
  queries never depend on a multi-table join for authorization.
- Reusable standard addresses are stored in `addresses` (ULID PK, optional FK to
  `users` or `businesses`) with an owner XOR check and partial unique indexes so
  one address row belongs to exactly one owner.
- Provider event identity, transaction identity and outbox message identity
  are enforced with database unique indexes, not application checks.
- Monetary amounts are integer minor units.
- Delivery attempts are append-only; replay inserts a new attempt for the
  same event rather than creating a new transaction.
- The outbox schema is designed for writes in the same transaction as an
  accepted webhook event, but webhook ingestion and outbox dispatch are not
  implemented in runtime code.

## Database vs. driver

The schema targets Neon PostgreSQL. The current client uses the standard
`pg` driver against Neon's pooled endpoint, which also lets the same code run
against the local Docker Postgres. KMS envelope encryption uses API-only encrypt
and decrypt package subpaths; provider validation is synchronous and the email
worker has no credential or KMS access.

## Deployment

The GitHub Actions and SST stage architecture is documented in
[`docs/deployment.md`](../deployment.md).
