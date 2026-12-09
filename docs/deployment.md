# PayRail deployment

This document describes the GitHub Actions + SST deployment architecture. It is
intentionally explicit about values that must be supplied by the operator:
**no AWS account IDs, role ARNs, repository names or credentials are committed
to this repository.**

## Environment map

| Environment | Git branch | SST stage | GitHub Environment |
| --- | --- | --- | --- |
| Development | `dev` | `dev` | `development` |
| Staging | `staging` | `staging` | `staging` |
| Production | `main` | `production` | `production` |

The stage map lives in `infrastructure/stages.ts`; `sst.config.ts` repeats the
closed allow-list inline because SST forbids imports outside `run()`. CI-stage
isolation is enforced by `scripts/validate-deploy-context.mjs`. The legacy stage
name `prod` and any other unknown stage are always rejected. `npm run sst:dev`
passes `--stage dev` explicitly, so local development no longer depends on
SST's personal-username stage. Every stage gets its own SST stack, API Gateway,
Lambda, encrypted secret object, SSM passphrase and GitHub Environment secrets.

> **Migration note:** the previous workflow deployed production with stage
> `prod`, while `sst.config.ts` only applied production protections to stage
> `production`. Switching to `production` creates a **new** SST stack; the old
> `prod` stack is not deleted automatically. Do not remove it without explicit
> approval and a resource inventory.

> **Region migration note:** deployments are now pinned to `eu-north-1`.
> SST resources and the bootstrap parameter previously created in
> `eu-central-1` remain there; changing the region creates new stacks and a new
> per-region bootstrap rather than moving existing resources. Inventory those
> resources before removing anything. Do not delete the `eu-central-1` stacks
> or bootstrap without explicit approval.

## Workflow architecture

```text
pull_request ──▶ ci.yml (lint → typecheck → config guard → test → db:check → audit → build)
                  └─ no AWS credentials, no deploy, no migrations

push dev ───────▶ deploy-dev.yml ─┐
push staging ───▶ deploy-staging.yml ├─▶ deploy.yml (reusable)
push main ──────▶ deploy-prod.yml ─┘      ├─ verify (ci.yml)
                                          ├─ guard stage/branch/environment/DB
                                          ├─ OIDC role assumption
                                          ├─ sst secret set (pooled URL)
                                          ├─ db:migrate (dev/staging only)
                                          └─ sst deploy --stage <stage>

dispatch ───────▶ migrate-prod.yml (main only, production approval)
                                          ├─ explicit MIGRATE PRODUCTION input
                                          ├─ Neon snapshot ID + attestation
                                          ├─ context + direct-URL guards
                                          └─ db:migrate (no AWS credentials)
```

- `.github/workflows/ci.yml` runs on **pull requests only** (plus as a reusable
  verification target). It has `permissions: contents: read`, never requests
  `id-token: write`, and gates on a production-dependency audit at
  high severity.
- `.github/workflows/deploy.yml` is the only reusable deployment workflow. Its
  deploy job uses `id-token: write`, sets the GitHub Environment (which supplies
  approval rules and secrets), and has a 30 minute timeout. A context guard runs
  with no secrets, then a database-target guard runs before OIDC credentials are
  issued.
- `deploy-dev.yml`, `deploy-staging.yml` and `deploy-prod.yml` contain no deploy
  steps. They only supply the stage, environment, region and environment-scoped
  secrets.
- `concurrency` is keyed by stage with `cancel-in-progress: false`, so deploys
  queue instead of cancelling an active SST/Pulumi operation. There is no
  automatic `sst unlock`.
- On failure, a diagnostic step prints the stage and runs `sst diagnostic`
  best-effort. No credentials are printed.
- All external GitHub Actions are pinned to verified 40-character commit SHAs.
  Dependabot checks npm and GitHub Actions weekly and opens verification-only
  pull requests. SST is pinned to exactly `3.19.3`.

## GitHub Environment setup

Create three environments in **Settings → Environments**: `development`,
`staging`, `production`.

### Secrets (same names in every environment)

| Secret | Purpose |
| --- | --- |
| `AWS_ROLE_ARN` | ARN of the OIDC deployment role for that environment |
| `DATABASE_URL` | Pooled Neon URL; injected into the Lambda as `DatabaseUrl` |
| `DATABASE_URL_DIRECT` | Direct Neon URL; used **only** by `npm run db:migrate` |

Keep these **environment-scoped**, not repository-scoped. The reusable workflow
declares the environment and receives the matching values; the named secrets
are passed by the caller workflows. Setting them at repository level too would
allow the wrong environment's values to be used.

### Variables

| Variable | Scope | Example value | Purpose |
| --- | --- | --- | --- |
| `PAYRAIL_REPOSITORY` | Repository | `your-org/payrail` | Expected `github.repository` |
| `PAYRAIL_OWNER_ID` | Repository | immutable numeric owner ID | Compared with `github.repository_owner_id` and the OIDC trust parameter |
| `PAYRAIL_REPOSITORY_ID` | Repository | immutable numeric repo ID | Compared with `github.repository_id` and the OIDC trust parameter |
| `PAYRAIL_DEPLOY_ACTORS` | Repository | `alice,bob` | Allow-list for `github.actor` |
| `AWS_ACCOUNT_ID` | Repository | 12-digit account ID | Verified before and after OIDC role assumption |
| `DB_NAME` | Environment | `payrail_dev` / `payrail_staging` / `payrail_prod` | Exact Neon database name validated against both connection strings |
| `PAYRAIL_API_LAMBDA_ROLE_ARN` | Environment | stage-specific retained API execution role ARN | Only API role SST may pass to Lambda |
| `PAYRAIL_WORKER_LAMBDA_ROLE_ARN` | Environment | stage-specific retained worker execution role ARN | Only worker role SST may pass to Lambda |
| `PAYRAIL_CORS_ORIGINS` | Environment | `https://app.example.com,https://admin.example.com` | Exact origins allowed by API Gateway and the Express CORS middleware; empty disables CORS, wildcards are rejected |
| `PAYRAIL_ALARM_SNS_TOPIC_ARN` | Environment | stage-specific SNS topic ARN | Optional alarm action destination; leave unset to keep alarms without notifications |

`scripts/validate-deploy-context.mjs` fails closed when the stage, GitHub
Environment, source branch/ref type, trusted event, repository name, immutable
repository IDs, actor, region (`eu-north-1`), database name or Lambda role do not
match the expected mapping. The first guard runs before any secret or AWS
credential exists; the second runs before OIDC login. This prevents a dev push
from deploying staging or production resources and catches copied database URLs.

### Protection rules

- Add required reviewers to the `production` environment. This gates the
  `deploy` job in `deploy.yml`.
- Optionally add reviewers to `staging`.
- Limit who can push to `dev`, `staging` and `main` via branch protection.

## AWS OIDC setup (manual, one time)

Two CloudFormation templates replace the previous single template:

1. `infrastructure/github-oidc-provider.yaml` creates the **account-wide**
   GitHub OIDC provider once and retains it on stack deletion.
2. `infrastructure/github-oidc.yaml` creates retained API and worker Lambda
   execution roles and one deploy role per environment. `sst.config.ts` creates
   the provider-credentials KMS key and alias with the other stage resources.

Get the immutable IDs before deploying (requires `gh` and authentication):

```powershell
gh api repos/<owner>/<repo> --jq '.id, .owner.id'
```

Replace all placeholders below. These commands modify AWS and were **not**
executed as part of this implementation.

```powershell
# 1. One retained provider for the account.
aws cloudformation deploy `
  --template-file infrastructure/github-oidc-provider.yaml `
  --stack-name payrail-github-oidc-provider `
  --tags Project=PayRail Environment=account ManagedBy=CloudFormation Owner=PayRail `
  --region eu-north-1

# 2-4. One role stack per environment.
$environments = @(
  @{ Environment = "development"; Stage = "dev"; Branch = "dev" },
  @{ Environment = "staging"; Stage = "staging"; Branch = "staging" },
  @{ Environment = "production"; Stage = "production"; Branch = "main" }
)

foreach ($envConfig in $environments) {
  aws cloudformation deploy `
    --template-file infrastructure/github-oidc.yaml `
    --stack-name "payrail-github-oidc-$($envConfig.Environment)" `
    --parameter-overrides `
      GitHubOrg=<owner> `
      GitHubRepo=<repo> `
      GitHubOwnerId=<owner-id> `
      GitHubRepoId=<repo-id> `
      GitHubEnvironment=$($envConfig.Environment) `
      SSTStage=$($envConfig.Stage) `
      GitHubBranch=$($envConfig.Branch) `
    --capabilities CAPABILITY_NAMED_IAM `
    --tags Project=PayRail "Environment=$($envConfig.Stage)" ManagedBy=CloudFormation Owner=PayRail `
    --region eu-north-1
}
```

Each role stack has three outputs:

| Output | Where to put it |
| --- | --- |
| `RoleArn` | `AWS_ROLE_ARN` secret in the matching GitHub Environment |
| `ApiExecutionRoleArn` | `PAYRAIL_API_LAMBDA_ROLE_ARN` variable in the matching GitHub Environment |
| `WorkerExecutionRoleArn` | `PAYRAIL_WORKER_LAMBDA_ROLE_ARN` variable in the matching GitHub Environment |

The API receives the SST-created KMS alias, never a raw key ARN.

Do not delete the old role stacks or provider until the new stacks are verified
and all references have been updated. The provider and execution roles have
`Retain` policies. The KMS key follows the normal SST stage lifecycle.

### Trust boundary

Each role uses immutable GitHub subject claims:

```text
token.actions.githubusercontent.com:aud = sts.amazonaws.com
token.actions.githubusercontent.com:sub = repo:<owner>@<owner-id>/<repo>@<repo-id>:environment:<environment>
token.actions.githubusercontent.com:repository_owner_id = <owner-id>
token.actions.githubusercontent.com:repository_id = <repo-id>
token.actions.githubusercontent.com:ref = refs/heads/<mapped-branch>
token.actions.githubusercontent.com:event_name = push or workflow_dispatch
token.actions.githubusercontent.com:job_workflow_ref = <owner>/<repo>/.github/workflows/deploy.yml@refs/heads/<mapped-branch>
```

All conditions use `StringEquals`. A token for `development` cannot assume the
`staging` or `production` role, and the legacy name-only subject
`repo:<owner>/<repo>:environment:<environment>` is no longer accepted. The IAM
role GitHub assumes to **deploy** is separate from the retained Lambda execution
roles; SST is configured to pass only the API and worker roles.

Repositories created after `2026-07-15`, renamed, transferred, or opted in to
immutable OIDC subjects must use the `@<id>` subject form. Verify the IDs before
running the stacks.

### Permissions

The deploy policy no longer uses wildcard service actions or
`iam:PassRole: *`:

- SSM access is limited to `/sst/bootstrap`, its exact legacy pointer, and
  `/sst/passphrase/payrail/<stage>`.
- SST state objects are limited to the `payrail/<stage>` prefixes. SST secrets
  live in the state bucket, not in SSM.
- `iam:PassRole` is allowed only for the stage's retained API and worker
  execution roles and only for `lambda.amazonaws.com`.
- IAM role lifecycle is limited to `payrail-*` roles; user and access-key
  management actions are explicitly denied.
- Bootstrap-only S3/ECR permissions remain account-wide because SST creates
  shared `sst-state-*`, `sst-asset-*` and `sst-asset` resources. KMS decrypt is
  constrained with `kms:ViaService` and `kms:CallerAccount` because SSM does not
  expose a per-parameter key ARN.

## Provider infrastructure

Each stage deploys:

- A rotating symmetric KMS key created by SST and aliased
  `alias/payrail-provider-credentials-<stage>`.
- API role access to scoped `kms:GenerateDataKey` and `kms:Decrypt` from the SST
  key policy, plus the email queue producer grant only.
- Worker role access to the email queue consumer grant only; it has no provider
  credential or KMS permission.
- No provider-validation queue or worker. Validation happens synchronously in
  the API request.

The key policy enforces a three-key encryption context (`businessId`,
`connectionId`, `provider`) for both API calls. See
[`security/provider-credentials.md`](./security/provider-credentials.md) for the
full contract and [`runbooks/provider-credentials.md`](./runbooks/provider-credentials.md)
for operational checks. The `provider_connections` migration is human-owned and
is not generated or applied by agents.

If an AWS Organizations SCP denies an action, adding IAM permissions will not
override it. The `eu-north-1` ECR bootstrap block observed during this work must
be resolved by the organization owner.

## Database migrations

- `npm run db:migrate` uses `drizzle-orm/node-postgres/migrator` with the
  committed migration journal in `packages/database/src/migrations`. Re-running
  it is safe: Drizzle records applied migrations.
- The migration command receives `DATABASE_URL_DIRECT` through the `DATABASE_URL`
  variable because Neon pooled endpoints do not support migration DDL.
- `dev` and `staging` migrations run in their deploy workflows after the context
  guard and OIDC login, and before `sst deploy`.
- **Production migrations never run on push to `main`**, in a pull request, or
  in the production deploy workflow. They run only from the dispatch-only
  `migrate-prod.yml` workflow described below.
- Pull requests run `npm run db:check` (migration journal consistency) but
  never migrate or seed.
- Seeding is opt-in via `run_seeds` and currently fails closed because no
  verified, safe seed script exists. Do not enable it until one is added and
  reviewed.
- Risks/limitations: migrations are not automatically rolled back; additive,
  backward-compatible migrations are required. Destructive schema changes need
  a separate, reviewed procedure.

## Production migration approval

Production migrations require three independent gates:

1. **Dispatch from `main` only.** `migrate-prod.yml` has no `push` or
   `pull_request` trigger. Its job also checks `refs/heads/main` and
   `workflow_dispatch`.
2. **Environment approval.** The job targets the `production` GitHub
   Environment, so its required reviewers approve the run. The actor must also
   be in `PAYRAIL_DEPLOY_ACTORS`, and the immutable repository IDs must match.
3. **Explicit confirmation and backup attestation.** The operator supplies:
   - `confirm_migration`: exactly `MIGRATE PRODUCTION`
   - `backup_snapshot_id`: the ID of a Neon snapshot created immediately before
     the migration
   - `backup_verified`: checked after confirming in the Neon console that the
     snapshot exists and can be restored

`scripts/verify-production-migration.mjs` fails closed if any of these inputs
or context values are missing. It is an **attestation gate**: this repository
does not call Neon's API and cannot independently prove the snapshot exists.
The operator must perform that check.

Create the snapshot in the Neon console, then dispatch from `main`:

```powershell
gh workflow run migrate-prod.yml --ref main `
  -f confirm_migration="MIGRATE PRODUCTION" `
  -f backup_snapshot_id="<neon-snapshot-id>" `
  -f backup_verified=true
```

The workflow then runs the normal context guard, validates both connection
strings (including database name and verified TLS mode), and runs only the
direct-URL migration step. It does not request AWS credentials or deploy the
SST stack.

## Deploying

### Via GitHub (preferred)

Push to the branch for the target environment:

```powershell
git push origin dev       # -> development / stage dev
git push origin staging   # -> staging / stage staging
git push origin main      # -> production / stage production (requires approval)
```

Or dispatch the workflow from the correct branch:

```powershell
gh workflow run deploy-dev.yml --ref dev
gh workflow run deploy-staging.yml --ref staging
gh workflow run deploy-prod.yml --ref main
```

Manual dispatch from any other branch fails the context guard.

### Local / break-glass deployment (manual)

Local commands use your shell's AWS credentials, not the GitHub OIDC role.
Use the wrapper so the stage, database URLs and production confirmation are
checked before any command runs:

```powershell
$env:DATABASE_URL = "<pooled-neon-url>"
$env:DATABASE_URL_DIRECT = "<direct-neon-url>"

npm run deploy:local -- dev --dry-run     # preview only
npm run deploy:dev                         # ensure secret, migrate, deploy dev
npm run deploy:staging                     # ensure secret, migrate, deploy staging

$env:CONFIRM_PRODUCTION = "DEPLOY PRODUCTION"
npm run deploy:production                  # deploy only; no migration
```

The first step in each wrapper (and `npm run sst:dev`) is
`scripts/setup-sst-secret.mjs`. It reads every secret registered in
`SECRET_MANIFEST` from the shell or `.env`, validates it, and writes the SST
secret only when it is missing or changed. Local fingerprints in `.sst/secrets/`
prevent repeat AWS writes. You can also run it directly:

```powershell
npm run setup:sst -- dev
npm run setup:sst -- dev --dry-run
npm run setup:sst -- dev --force
```

To add a new SST secret later, register it once in `SECRET_MANIFEST`
(`scripts/setup-sst-secret.mjs`), declare it in `infrastructure/sst.config.ts`
and in the app env schema, add its GitHub secret to `.github/workflows/deploy.yml`
(`secrets:` block and the "Store SST secrets" step env), and document it in
`.env.example`. The same script and CI step will then handle it.

The local production path deliberately omits the migration step. Production
schema changes must use `migrate-prod.yml` so the approval and snapshot gates
cannot be bypassed.

`npm run deploy:local -- <unknown-stage>` fails closed. `npm run sst:dev` is for
interactive development with stage `dev` and requires bootstrap permissions; see
the README.

## Production approval

Production deploys are triggered only by pushes to `main` (or a dispatch from
`main`). The `production` GitHub Environment must have required reviewers; the
deploy job is the job that waits for that approval. No dev or staging branch
can trigger it, and the context guard rejects mismatched refs even if a
workflow is dispatched manually. The production deploy passes
`run_migrations: false`; schema changes use the separate approval-only
`migrate-prod.yml` workflow above.

## Troubleshooting

| Symptom | Likely cause | Action |
| --- | --- | --- |
| `AccessDeniedException ... ssm:GetParameter .../sst/bootstrap` | Local or CI identity lacks SST bootstrap permission | Grant read on the exact `/sst/bootstrap` and `/sst/passphrase/payrail/<stage>` parameters in `eu-north-1` (see README for local dev) |
| `AccessDenied: User: ... is not authorized to perform: s3:CreateBucket ... sst-asset-*` | Local identity cannot create SST's bootstrap asset bucket | Grant the S3, ECR and SSM bootstrap permissions in the README; bootstrap is per account **and region**, so `eu-north-1` needs its own |
| `AccessDeniedException: User: ... is not authorized to perform: ecr:CreateRepository ... repository/sst-asset` | Local identity cannot create SST's shared ECR bootstrap repo | `AdministratorAccess` should allow this. Verify the policy is attached to the **exact IAM user in the error**, then check inline denies, permissions boundaries and AWS Organizations SCPs. An explicit SCP deny cannot be overridden with more IAM policies |
| `ParameterNotFound: /sst/bootstrap` | No bootstrap in the target region/account | Confirm region `eu-north-1`; run one successful `sst deploy` to create it |
| `Unsupported SST stage "prod"` | Old stage name | Use `production`; inventory the legacy `prod` stack before removing it |
| `Stage "dev" requires GitHub environment "development"` | Wrong environment input | Fix the caller workflow; do not bypass the guard |
| `DATABASE_URL points at database ... expected ...` | Wrong environment secret copied | Replace the environment-scoped connection string; check `DB_NAME` variable |
| SST/Pulumi states a resource is locked | Previous deployment interrupted | Wait for the queued run to finish; investigate before any manual `sst unlock`. Never enable forced unlocks in CI |
| Region mismatch | Shell profile defaults elsewhere | Region is pinned in `sst.config.ts` and CI; align any local `AWS_REGION` override |

## Repository hardening summary

Phase 2B changed only repository files. It corrected these outdated assumptions:

| Earlier assumption | Current implementation |
| --- | --- |
| Webhook raw bodies were kept as strings | `req.rawBody` is a `Buffer`; webhook routes verify HMACs before JSON parsing |
| Neon TLS could be weak or ambiguous | Remote pools force `rejectUnauthorized: true`; weak `sslmode` values are rejected by deployment guards |
| Full errors and `AppError.details` could be returned | Errors are logged as structured, redacted JSON and clients receive generic responses |
| CORS was implicitly open | Explicit exact-origin allow-list at Express and API Gateway; wildcards fail closed |
| API throttling, memory, concurrency and retention were defaults | Stage-controlled values are now explicit (dev leaves concurrency unreserved for account compatibility) |
| CloudWatch alarms did not exist | Stage-gated Lambda and API alarms are defined with optional SNS actions |
| Production migrations ran on every push to `main` | Production deploys never migrate; dispatch-only approval + snapshot attestation required |
| Actions and SST were float-tagged | Actions pinned to verified SHAs; SST pinned to `3.19.3` |
| Dependency auditing was off | CI gates high-severity production advisories; Dependabot is enabled |

Production dependencies were updated to `drizzle-orm@0.45.4` and `zod@4.6.7`
to clear the high-severity advisories. Development-only advisories in the SST /
Vitest toolchain are reported by `npm run audit:full` but are not part of the
runtime deployment gate.

See [`cost-controls.md`](./cost-controls.md) for budgets, anomaly detection and
manual operator steps. Budgets and anomaly detection notify; they are not hard
limits.

## Validation status

Workflow YAML, CloudFormation template structure, lint, typecheck, tests,
configuration invariants, migration journal validation, production dependency
audit and the production bundle are checked locally with `npm run lint`,
`npm run typecheck`, `npm test`, `npm run validate:config`, `npm run db:check`,
`npm run audit` and `npm run build`. SST 3.19.3 component properties were
verified against the installed platform source. **AWS OIDC role assumption,
GitHub Environment approval, GitHub OIDC claim values, Neon API verification and
end-to-end SST deployments were not executed against AWS, GitHub or Neon as
part of this change.**
