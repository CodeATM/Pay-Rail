# Paystack provider

Paystack has a functional connection adapter and signed inbound webhook
ingestion. This page covers Paystack credential connections and webhook
verification; no payment API flow is implemented here.

## Credential fields

| Field | Required | Storage |
| --- | --- | --- |
| `secretKey` | Yes | Encrypted in `provider_connections.secret_ciphertext` |
| `webhookSecret` | No | Encrypted in the same envelope |

The API accepts credentials only in the JSON request body. It validates them
with the Paystack adapter, encrypts them, and immediately discards the plaintext
values. Credentials are never logged, returned, cached, or placed on SQS.

## Environment binding

- A `test` connection requires a key beginning with `sk_test_`.
- A `live` connection requires a key beginning with `sk_live_`.

The prefix check happens before any network call. A mismatch returns a safe
validation error that does not echo the key.

## Validation request

The adapter calls:

```text
GET https://api.paystack.co/bank?perPage=1&country=nigeria
Authorization: Bearer <secret key>
```

The response is considered valid only when HTTP status is `2xx` and the JSON
payload has `status: true` with an array in `data`. HTTP `401`/`403` produces a
safe "rejected the secret key" reason. Transport failures, malformed JSON and
unexpected status codes produce a generic validation error; the underlying
error text is never included.

The `country=nigeria` parameter is deliberate: the scope is the minimum
read-only bank lookup needed to prove the key works.

## Webhook secret

Paystack validation needs only `secretKey`; `webhookSecret` is optional. When
supplied it is encrypted in the same envelope as `secretKey` and is available to
the API decryptor. The generated webhook URL is
`{API_BASE_URL}/webhooks/paystack/{test|live}/{connectionPublicId}`.

Modern deliveries use `Paystack-Signature: t=<unix seconds>,v1=<kid>:<hex>`.
The API verifies the HMAC-SHA512 of `t + "." + exact raw bytes` with the whole
signing secret, allows multiple `v1` values during signing-secret rotation, and
rejects timestamps more than five minutes from server time. Legacy
`x-paystack-signature` is accepted as HMAC-SHA512 of the exact raw body with the
API secret key; because it has no timestamp, it provides no replay protection.
Both comparisons are constant-time. Failed verification creates no database row.

## Rotation

`POST .../connections/:connectionPublicId/rotate` validates the replacement
credential first. Only after validation succeeds does the API encrypt under the
same `(businessId, connectionId, provider)` context and replace the ciphertext,
data key, key ARN, external account ID, status and validation timestamp in one
transaction. A failed rotation leaves the previous credential intact.

## Limitations

- The adapter does not enumerate accounts or store a Paystack account ID by
  default; `externalAccountId` remains `null` unless validation returns one.
- Synchronous validation updates connection status and `lastValidatedAt`;
  provider outages and timeouts are audited without invalidating credentials.
- No payments or transaction verification APIs are part of this milestone.
- Inbound webhooks are persisted and deduplicated, but outbound delivery, replay,
  reconciliation, and transaction creation are not implemented.
- The current `webhook_events` schema source requires a human-owned migration
  before deployment; no migration was generated or applied here.
- No live Paystack call was made during implementation. Tests use an injected
  fetch implementation.
