# Flutterwave provider

Flutterwave has a functional credential-connection adapter and signed inbound
webhook ingestion. This page covers credential validation and webhook
verification; no payment, payout, or transaction verification API flow is
implemented here.

Official references used for this adapter:

- [Authentication](https://developer.flutterwave.com/docs/authentication)
- [Get all banks](https://developer.flutterwave.com/api/banks/get-all-banks)
- [Common errors](https://developer.flutterwave.com/docs/errors)

## Credential fields

| Field | Required | Storage |
| --- | --- | --- |
| `secretKey` | Yes | Encrypted in `provider_connections.secret_ciphertext` |
| `webhookSecret` | No for connection management, required for webhook ingress | Encrypted in the same envelope |

The API accepts credentials only in the JSON request body. It validates them
with the Flutterwave adapter, encrypts them, and immediately discards the
plaintext values. Credentials are never logged, returned, cached, or placed on
SQS.

## Environment binding

- A `test` connection requires a key beginning with `FLWSECK_TEST-`.
- A `live` connection requires a key beginning with `FLWSECK-`.

The prefix check follows Flutterwave's documented test/live key distinction and
happens before any network call. A mismatch returns a safe validation error that
does not echo the key.

## Validation request

The adapter calls the documented read-only bank-list endpoint:

```text
GET https://api.flutterwave.com/v3/banks/NG
Authorization: Bearer <secret key>
```

`NG` is the ISO-2 country code required by the endpoint. The response is
considered valid only when HTTP status is `2xx` and the JSON payload has
`status: "success"` with an array in `data`. HTTP `401`/`403` produces a safe
"rejected the secret key" reason. Non-OK responses, transport failures,
malformed payloads and timeouts are reported separately from invalid credentials;
the underlying error text and credential are never included.

## Webhook verification

The generated webhook URL is
`{API_BASE_URL}/webhooks/flutterwave/{test|live}/{connectionPublicId}`.
Flutterwave sends `verif-hash`; the API compares it directly with the decrypted
`webhookSecret` using a constant-time comparison. A missing secret or header is
rejected with a generic `401`, and the API secret key is never accepted as a
substitute. Raw bytes are stored only after a successful verification.

## Rotation

`POST .../connections/:connectionPublicId/rotate` validates the replacement
credential first. Only after validation succeeds does the API encrypt under the
same `(businessId, connectionId, provider)` context and replace the ciphertext,
data key, key ARN, status and validation timestamp in one transaction. A failed
rotation leaves the previous credential intact.

## Limitations

- `externalAccountId` remains `null` because the bank-list probe does not return
  a Flutterwave account identifier.
- Synchronous validation updates connection status and `lastValidatedAt`;
  provider outages, malformed responses, transport failures and timeouts are
  audited without invalidating credentials.
- No live Flutterwave call was made during implementation. Tests use an injected
  fetch implementation.
- Inbound webhooks are persisted and deduplicated, but outbound delivery, replay,
  reconciliation, and transaction creation are not implemented.
- The current `webhook_events` schema source requires a human-owned migration
  before deployment; no migration was generated or applied here.
