# Payrail

A multi-provider payment reliability layer for Nigerian/African businesses.
Payrail verifies, deduplicates, normalizes and reliably delivers payment events
from Paystack and Flutterwave.

> **Current status: Milestone 4 inbound webhook acceptance.** The repository
> contains the Express-on-Lambda API, Drizzle schema, SST application config,
> centralized SQS email delivery, a provider registry with functional Paystack
> and Flutterwave credential-validation adapters, KMS-encrypted provider
> connection management, and signed inbound webhook ingestion with durable raw
> event persistence and database-enforced idempotency. Remita and BACHs remain
> registry-only. Payments, transaction verification, outbound webhook delivery,
> replay, reconciliation, and outbox dispatch are outside this milestone.
> Provider endpoints require an active-business owner/admin user session; company
> API keys are rejected. Human-owned migration artifacts exist under
> `packages/database/src/migrations/`; this work did not generate, edit or apply
> them, and deployment remains a human decision. Migration `0002` currently has
> a PostgreSQL-invalid index predicate that requires human correction.

## Identifier format

- **Internal database keys** are ULIDs (26 characters). All relationships,
  foreign keys, and authorization checks use these internal IDs.
- **External public IDs** are seven-character uppercase alphanumeric strings
  (for example `A1B2C3D`). Only public IDs are exposed by the API or delivered to
  clients.
- Routes accepting a public ID resolve it to the internal key before any
  authorization check or database relationship is used.
- Every externally addressable table has a unique `public_id` constraint, and
  insert paths retry on that specific unique-constraint collision.

See [`docs/identifiers.md`](./docs/identifiers.md) for the full policy and table
inventory.

## Agent boundaries

Database migrations are human-owned. AI agents and automation must not edit,
regenerate, delete, generate, or apply migrations, or change any database schema.
See [`AGENTS.md`](./AGENTS.md) for the explicit rules.

## Architecture

```mermaid
flowchart TD
    B[Business Applications] -->|REST API| GW[API Gateway]
    GW --> API[Express API on AWS Lambda]
    API --> DB[(Neon PostgreSQL)]
    API -->|typed event| EQ[SQS EmailProcessingQueue]
    EQ --> EW[Notification worker]
    EW -->|React Email| RESEND[Resend]
    API -->|GenerateDataKey and Decrypt, scoped context| KMS[Stage KMS key]
    API -->|synchronous credential validation only| PS[Paystack API]
    API -->|synchronous credential validation only| FW[Flutterwave API]
```

The code-verified source of truth is [`docs/ARCHITECTURE.md`](./docs/ARCHITECTURE.md).
`payrail-architecture-and-decisions.md` and
[`docs/architecture/overview.md`](./docs/architecture/overview.md) are historical
background. Deployment/cost controls are in
[`docs/deployment.md`](./docs/deployment.md) and
[`docs/cost-controls.md`](./docs/cost-controls.md). Provider management is
documented in [`docs/providers/overview.md`](./docs/providers/overview.md), with
the credential contract in
[`docs/security/provider-credentials.md`](./docs/security/provider-credentials.md)
and the operational runbook in
[`docs/runbooks/provider-credentials.md`](./docs/runbooks/provider-credentials.md).

## Repository layout

```text
apps/api/              Express HTTP app + Lambda handler
apps/workers/          SQS handlers; the email notification worker is the only runtime handler
packages/config        Zod-validated environment loading
packages/email-contracts All email runtime code: contracts, SQS publisher, templates, renderer, worker, preview
packages/providers     Provider registry, definitions and adapters
packages/provider-credentials API-side KMS envelope encrypt/decrypt codecs
packages/shared        IDs, errors and time helpers
packages/database      Drizzle schema, client and migrations
infrastructure/        SST application definition
tests/                 Cross-package unit and integration tests
```

## Prerequisites

- Node.js 22+ (24 recommended)
- npm 10+
- Docker (for the local Postgres used in development)
- An AWS account for `sst deploy` (not needed for local work)

## Setup

```powershell
npm install
Copy-Item .env.example .env        # then edit DATABASE_URL for Neon
npm run db:local:up                # local Postgres on localhost:5432
npm run db:migrate
npm run dev
```

`GET http://localhost:3000/api/v1/health` should return `{"status":"ok",...}`.
`GET http://localhost:3000/api/v1/openapi.json` serves the OpenAPI spec and `GET http://localhost:3000/api/v1/docs` renders the Scalar API reference UI. All API routes are served under `/api/v1`.

To use Neon instead of local Postgres, put the pooled connection string in
`DATABASE_URL` (and the direct connection string in `DATABASE_URL_DIRECT` for
migrations) in `.env`.

## Useful commands

| Command | Purpose |
| --- | --- |
| `npm run lint` | Run ESLint across the repository |
| `npm test` | Run all Vitest tests |
| `npm run typecheck` | Type-check every workspace package |
| `npm run db:generate` | Generate a migration after a schema change |
| `npm run db:migrate` | Apply migrations to `DATABASE_URL` |
| `npm run db:studio` | Open Drizzle Studio |
| `npm run email:preview -- --list` | List email template file names |
| `npm run email:dev` | Render all email previews and serve them locally |
| `npm run sst:dev` | Set manifest SST secrets if needed, then run SST dev for stage `dev` |
| `npm run validate:config` | Parse workflow/template YAML and check hardening invariants |
| `npm run setup:sst -- dev` | Read `.env` and set all manifest SST secrets only when needed |
| `npm run audit` | Audit production dependencies at high severity |
| `npm run audit:full` | Report all dependency advisories, including dev tooling |
| `npm run deploy:local -- dev --dry-run` | Preview a guarded local deployment |
| `npm run deploy:dev` | Set the secret, migrate and deploy stage `dev` locally |
| `npm run deploy:production` | Deploy stage `production` after confirmation; never migrates |

Before deploying, set the SST secrets. The setup script reads each secret from
your shell or `.env` (using `scripts/setup-sst-secret.mjs` as the manifest),
validates it, and stores it in SST for the selected stage. It keeps fingerprints
under `.sst/secrets/`, so it skips the AWS write when a value has not changed:

```powershell
npm run setup:sst -- dev                  # set only if missing or changed
npm run setup:sst -- dev --dry-run        # preview, no AWS calls
npm run setup:sst -- dev --force          # overwrite explicitly
```

The deploy wrappers and `npm run sst:dev` call this script automatically.
Production additionally requires `CONFIRM_PRODUCTION="DEPLOY PRODUCTION"`.

To add a new secret later: add one entry to `SECRET_MANIFEST` in
`scripts/setup-sst-secret.mjs`, declare it in `infrastructure/sst.config.ts`
and `packages/config`, pass it through `.github/workflows/deploy.yml`, and
document its env var in `.env.example`. No extra setup commands are needed.

## Local SST development

`npm run sst:dev` uses **your shell's AWS credentials**, not the GitHub OIDC
role. It also requires `PAYRAIL_API_LAMBDA_ROLE_ARN` and
`PAYRAIL_WORKER_LAMBDA_ROLE_ARN` in `.env`; these are the retained roles from
`infrastructure/github-oidc.yaml`. On the first `sst dev` or `sst deploy` in each
AWS account **and region**,
SST bootstraps supporting resources:

- `sst-state-*` — S3 bucket for Pulumi deployment state
- `sst-asset-*` — S3 bucket for Lambda bundles and static assets
- `sst-asset` — ECR repository for container images
- `/sst/bootstrap` — SSM parameter pointing at those resources

Because the app is pinned to `eu-north-1`, a bootstrap in another region does
not apply. The local identity needs permission to create and use these
resources. Adapted from [SST's IAM guide](https://docs.sst.dev/iam-credentials):

```json
{
  "Version": "2012-10-17",
  "Statement": [
    {
      "Sid": "SSTBootstrapStateBucket",
      "Effect": "Allow",
      "Action": [
        "s3:CreateBucket",
        "s3:PutBucketVersioning",
        "s3:PutBucketNotification",
        "s3:PutBucketPolicy",
        "s3:DeleteObject",
        "s3:DeleteObjectVersion",
        "s3:GetObject",
        "s3:ListBucket",
        "s3:ListBucketVersions",
        "s3:PutObject"
      ],
      "Resource": [
        "arn:aws:s3:::sst-state-*",
        "arn:aws:s3:::sst-state-*/*"
      ]
    },
    {
      "Sid": "SSTBootstrapAssetBucket",
      "Effect": "Allow",
      "Action": [
        "s3:CreateBucket",
        "s3:PutBucketVersioning",
        "s3:PutBucketNotification",
        "s3:PutBucketPolicy",
        "s3:DeleteObject",
        "s3:GetObject",
        "s3:ListBucket",
        "s3:PutObject"
      ],
      "Resource": [
        "arn:aws:s3:::sst-asset-*",
        "arn:aws:s3:::sst-asset-*/*"
      ]
    },
    {
      "Sid": "SSTBootstrapECRRepo",
      "Effect": "Allow",
      "Action": ["ecr:CreateRepository", "ecr:DescribeRepositories"],
      "Resource": [
        "arn:aws:ecr:eu-north-1:<account-id>:repository/sst-asset"
      ]
    },
    {
      "Sid": "SSTBootstrapSSMParameter",
      "Effect": "Allow",
      "Action": ["ssm:GetParameters", "ssm:PutParameter"],
      "Resource": [
        "arn:aws:ssm:eu-north-1:<account-id>:parameter/sst/passphrase/*",
        "arn:aws:ssm:eu-north-1:<account-id>:parameter/sst/bootstrap"
      ]
    },
    {
      "Sid": "SSTPayrailPassphrases",
      "Effect": "Allow",
      "Action": [
        "ssm:DeleteParameter",
        "ssm:GetParameter",
        "ssm:GetParameters",
        "ssm:PutParameter"
      ],
      "Resource": [
        "arn:aws:ssm:eu-north-1:<account-id>:parameter/sst/passphrase/payrail/dev",
        "arn:aws:ssm:eu-north-1:<account-id>:parameter/sst/passphrase/payrail/staging",
        "arn:aws:ssm:eu-north-1:<account-id>:parameter/sst/passphrase/payrail/production"
      ]
    },
    {
      "Sid": "SSTLiveLambda",
      "Effect": "Allow",
      "Action": [
        "appsync:EventSubscribe",
        "appsync:EventPublish",
        "appsync:EventConnect"
      ],
      "Resource": "*"
    }
  ]
}
```

This fixes bootstrap and CLI access. The identity also needs normal deploy
permissions (IAM, Lambda, API Gateway, logs, KMS); use the scoped actions in
`infrastructure/github-oidc.yaml` and the SST-managed key policy in
`infrastructure/sst.config.ts` as the starting point. Do not grant
`AdministratorAccess` to work around an SCP deny. CI does not use this user — it
uses the stage-specific OIDC roles.

The AWS region is pinned to `eu-north-1` in `sst.config.ts`, so no
`AWS_REGION` override is needed. Any SST bootstrap or stacks previously created
in `eu-central-1` remain there; the region change creates new per-region state
rather than moving resources. Inventory the old resources before removing them.

## CI/CD (GitHub Actions)

| Trigger | SST stage | GitHub Environment |
| --- | --- | --- |
| Pull request | none | lint, typecheck, tests, migration check, build only |
| Push to `dev` | `dev` | `development` |
| Push to `staging` | `staging` | `staging` |
| Push to `main` | `production` | `production` (required reviewers) |

All deployments go through one reusable workflow that verifies first, assumes
a stage-specific OIDC role, validates the stage/branch/database mapping, runs
migrations with the direct Neon URL, and deploys SST. No static AWS keys are
used, and pull requests never obtain AWS credentials.

See [`docs/deployment.md`](./docs/deployment.md) for the OIDC bootstrap
commands, immutable OIDC IDs, IAM trust policy, required environment
secrets/variables, production approval, migration safety and troubleshooting.

## Infrastructure security hardening

Phase 2A hardens the deployment control plane without changing the application
architecture:

- retained account-level OIDC provider plus stage-specific roles;
- immutable GitHub owner/repository IDs and branch/workflow/event conditions;
- stage-scoped SSM and SST state paths, and `PassRole` limited to one retained
  Lambda execution role per stage;
- fail-closed deployment context and database-target guards;
- explicit production confirmation for local deployment.

No AWS resources, GitHub settings, SST state or production data were changed by
these repository edits.

## Day 1 completion gate

- [x] npm TypeScript monorepo with domain-oriented packages
- [x] Express app with raw-body preservation and structured errors
- [x] Lambda handler entry point
- [x] SST HTTP API configuration
- [x] Drizzle schema for all initial tables and generated migrations
- [x] Vitest test setup and passing foundation tests
- [ ] Verified against Neon (awaiting connection string)
