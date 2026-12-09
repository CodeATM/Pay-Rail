# Runbook: provider credentials

This runbook covers operational checks for provider connections and the KMS
envelope. It contains no live commands that were executed during implementation;
operators must supply stage-specific values and follow change approval.

## Prerequisites

- AWS region `eu-north-1`.
- Stage in `dev`, `staging` or `production`; GitHub environment is
  `development`, `staging` or `production` respectively.
- `PAYRAIL_API_LAMBDA_ROLE_ARN` and `PAYRAIL_WORKER_LAMBDA_ROLE_ARN` for the
  matching environment.
- The stage KMS alias `alias/payrail-provider-credentials-<stage>`.
- Human-owned migration for `provider_connections` already applied.

## Verify infrastructure

```powershell
npm run validate:config
npm run typecheck
npm test
```

`validate:config` checks that:

- the role stack has separate retained API/worker roles;
- PassRole is limited to those two roles;
- the role stack does not create KMS resources; the API role can produce only
  to the email queue and gets KMS access only through the SST key policy;
- the worker role can consume only the email queue and has no KMS access;
- the SST-managed stage KMS key rotates and enforces `businessId`,
  `connectionId` and `provider` context keys for both API grants;
- SST wires the created alias, the split roles, and no validation queue;
- API Gateway and Express allow credentialed CORS with `X-CSRF-Token` and
  `DELETE`.

## Check a failed create or rotate

1. Confirm the caller is an active owner or admin user session of the resolved
   business. A URL public ID, a company API key, or a platform-administrator flag
   alone is never sufficient.
2. Check the response code:
   - `400` — unknown/enabled provider mismatch or registry-only provider. No
     encryption or provider call happened.
   - `403` — missing/inactive membership, member role, company API key, or invalid CSRF.
   - `409` — a connection already exists for that provider/environment.
   - `422` — provider definitively rejected the credential.
   - `503` — provider validation was unavailable or timed out; KMS encryption
     may also be unavailable. These are not reported as bad credentials.
   Paystack uses `GET https://api.paystack.co/bank?perPage=1&country=nigeria`.
   Flutterwave uses `GET https://api.flutterwave.com/v3/banks/NG`. Both send the
   secret only in the outbound `Authorization` header; neither adapter logs it.
3. Confirm the API Lambda's `PROVIDER_CREDENTIALS_KMS_KEY_ID` is the alias
   created by `sst.config.ts` and that the API role is named in both scoped
   `kms:GenerateDataKey` and `kms:Decrypt` key-policy statements.
4. Confirm no `ProviderValidationQueue` resource or
   `PROVIDER_VALIDATION_QUEUE_URL` remains in SST or Lambda configuration.
5. Do not enable `LOG_ERROR_DETAILS` in production. It cannot reveal the
   credential, but it is not needed for this triage.

## Check a failed manual validation

1. Inspect the `200` response body's `data.validation.outcome`:
   - `valid` — provider accepted the stored credential; `status` and
     `lastValidatedAt` were updated.
   - `invalid_credentials` — provider definitively rejected it; status is
     `disconnected` and `lastValidatedAt` was updated.
   - `provider_unavailable` / `provider_timeout` — transient provider failure;
     connection state is unchanged.
   - `credential_decryption_failed` — KMS or envelope decryption failed;
     connection state is unchanged.
2. Confirm the request supplied a valid CSRF token. A CSRF failure returns `403`
   before any decrypt or provider call.
3. Review `provider_connection.validated` audit rows for identifier and outcome
   metadata only. They never contain a credential.
4. If decryption failed, confirm the stored envelope's internal `connectionId`
   and provider still match the KMS context. A ciphertext from another business,
   connection, or provider cannot be decrypted under this context.
5. Do not broaden the key policy to fix a context failure; verify the caller role
   and exact context values instead.

## Suspected credential exposure

1. Rotate the provider secret at the provider itself first. A ciphertext rewrite
   alone does not invalidate a leaked plaintext key.
2. Call `POST .../connections/:connectionPublicId/rotate` with the new secret.
   Validation happens before the old envelope is replaced.
3. Review audit rows for `provider_connection.*` events. They contain identifiers
   only; they will not tell you whether a value leaked.
4. Review Lambda logs for the affected window. No provider-credential queue
   exists; escalate if any plaintext value appears and treat log access as in
   scope.
5. Delete the connection with `DELETE .../connections/:connectionPublicId` if it
   is no longer needed. This removes the database envelope but does not revoke
   the provider secret.

## Key incident considerations

- The stage key follows the SST lifecycle. Do not remove the stage or its KMS
  resources while any encrypted row may still need to be decrypted.
- KMS automatic rotation changes backing key material but keeps the alias and
  decrypts old ciphertexts transparently.
- Do not broaden the key policy to fix a permission error. Confirm the caller
  role, encryption context keys and provider allow-list instead.
- Never copy a credential into a GitHub variable, SST secret, `.env` file or
  issue report. Provider secrets belong only in the transient API request body
  and the encrypted envelope.

## Schema changes

A human may author and apply migrations from the Drizzle schema source. An agent
may generate a new migration with `npm run db:generate` and apply it with `npm
run db:migrate` only to a disposable `_test` database on an allowed
local/ephemeral host. Agents must not edit existing files under
`packages/database/src/migrations/`, run `db:push`, or target dev, staging or
production. See [`../../AGENTS.md`](../../AGENTS.md).
