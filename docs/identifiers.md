# Identifier policy

PayRail uses two different identifier classes. They are not interchangeable.

| Class | Format | Scope | Example | Used for |
| --- | --- | --- | --- | --- |
| Internal ID | ULID, 26 characters | Database only | `01J8Z5Q4WK2M3N4P5R6S7T8V9A` | Primary keys, foreign keys, joins, authorization |
| Public ID | Seven uppercase alphanumeric characters | API and external contracts | `A1B2C3D` | Client-facing resource handles |

Internal IDs are generated with `createAppId()` / `createUlid()`. Public IDs are
generated with `createPublicId()` and match `^[A-Z0-9]{7}$`.

Email verification and password-reset codes reuse the same seven-character
uppercase alphanumeric shape for usability. They are separate single-use
secrets generated with `createVerificationCode()`, stored only as hashes, and
never used as resource identifiers or relationships.

## Rules

1. Keep ULID primary keys. Do not replace them with public IDs.
2. Add a `public_id varchar(7) not null` column to every externally addressable
   table. Enforce it with a `<table>_public_id_uq` unique index.
3. Never serialize an internal ID as an API entity ID. API responses use
   `public_id`, and path parameters use `businessPublicId`-style names.
4. When an API accepts a public ID, validate and normalize it, resolve it to
   the internal primary key, then perform authorization and all relationships
   with the internal ID.
5. Do not add public IDs to internal-only tables. Sessions, profile rows,
   membership rows, token rows, addresses, audit logs, and the webhook outbox
   are referenced internally only.
6. On insert, retry only the named public-ID unique-constraint violation. Other
   unique violations (email, slug, dedupe key, etc.) must propagate immediately.

## Collision handling

`@payrail/database` exports:

- `isUniqueViolation(error)` — detects PostgreSQL code `23505`.
- `isPublicIdConflict(error, constraint)` — checks the specific constraint.
- `insertWithPublicIdRetry(constraint, insert, options)` — generates a new
  public ID and retries the insert when that constraint is hit.

Example:

```ts
await insertWithPublicIdRetry("users_public_id_uq", (publicId) =>
  tx.insert(users).values({ id: internalUserId, publicId, ...rest }),
);
```

The database constraint is the authority. Do not rely solely on a pre-insert
existence check, because that is race-prone.

## Table inventory

### Externally addressable (has `public_id`)

| Table | Unique constraint |
| --- | --- |
| `users` | `users_public_id_uq` |
| `businesses` | `businesses_public_id_uq` |
| `api_keys` | `api_keys_public_id_uq` |
| `provider_accounts` | `provider_accounts_public_id_uq` |
| `webhook_endpoints` | `webhook_endpoints_public_id_uq` |
| `reconciliation_runs` | `reconciliation_runs_public_id_uq` |
| `reconciliation_issues` | `reconciliation_issues_public_id_uq` |
| `payment_transactions` | `payment_transactions_public_id_uq` |
| `webhook_events` | `webhook_events_public_id_uq` |
| `delivery_attempts` | `delivery_attempts_public_id_uq` |
| `provider_connections` | `provider_connections_public_id_uq` |

All foreign keys still reference the internal `id` columns. The internal
`provider_connections.id` ULID is also part of the KMS encryption context; the
public ID is only an HTTP handle.

### Internal only (no `public_id`)

`profiles`, `memberships`, `sessions`, `email_verification_tokens`,
`password_reset_tokens`, `addresses`, `audit_logs`, and `outbox_messages`.

The webhook `outbox_messages` table is an internal queue dispatch table and is
unrelated to the removed email outbox.

## API surface

- `POST /auth/register` and `POST /auth/login` return `user.public_id`.
- `GET /auth/session` returns `user.public_id` and `business_public_id`.
- Business responses return `public_id`, never `id`.
- `GET /businesses/:businessPublicId` and
  `PATCH /businesses/:businessPublicId` resolve the public ID to the internal
  business key before checking active membership.
- Provider connection routes resolve both `businessPublicId` and
  `connectionPublicId` to internal ULIDs before membership checks, encryption
  context construction or database relationships. No internal ID is serialized
  in a connection response.
- Request IDs (`request_id` / `x-request-id`) remain ULIDs. They identify a
  request, not an entity, and are not public entity IDs.

## Email events

Email event IDs also use the public-ID format. `SendEmailTemplate` generates a
seven-character public ID when the caller does not provide one, and the SQS
event schema rejects any other format. These IDs are used as Resend idempotency
keys and appear in email logs.

## Migration boundaries

An agent may edit Drizzle schema source and affected application code, generate
new migrations with `npm run db:generate`, and apply them with `npm run
db:migrate` only to a disposable `_test` database on an allowed local/ephemeral
host. Existing migration files and drizzle metadata are never hand-edited, and
dev, staging and production remain human-owned. See
[`../AGENTS.md`](../AGENTS.md).

## Verification guards

`tests/repository.test.ts` fails if:

- an externally addressable table loses its seven-character `public_id` column
  or unique index;
- an internal outbox table gains a public ID;
- auth or business controllers start serializing internal IDs as entity IDs;
- email outbox schema or migration artifacts reappear.

`tests/shared.test.ts` covers public-ID generation and validation, and
`tests/database.test.ts` covers collision retries.
