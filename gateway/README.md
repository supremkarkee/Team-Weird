# Mock payment gateway (T-20)

A separate Node service that behaves like a real card payment provider, so the app's money code (T-21, T-41, T-42, T-53, T-64) is realistic. It meets the seven requirements in ERD §5, "What the mock gateway must support". No dependencies. All state is in memory, so restarting the gateway forgets every payment; start a new checkout after a restart.

This file is the contract the app's gateway client (T-21) codes against.

## Environment

| Variable                         | Used by         | Example                                                     |
| -------------------------------- | --------------- | ----------------------------------------------------------- |
| `GATEWAY_SECRET`                 | gateway and app | 32+ random characters, never committed                      |
| `GATEWAY_URL`                    | app             | `http://gateway:4000` (inside Docker)                       |
| `GATEWAY_PUBLIC_URL`             | gateway and app | `https://pay.localhost` (what the browser opens in Compose) |
| `APP_BASE_URL`, `STAFF_BASE_URL` | gateway         | the only places the browser may be sent back to             |
| `GATEWAY_SLOW_MS`                | gateway         | how late a slow test card replies; default `15000`          |

In Compose the gateway's port is not published. Caddy serves the browser card page on loopback HTTPS. See [local TLS setup](../docs/SETUP.md#trust-the-local-tls-certificate-t-974) to trust Caddy's public root. For a direct gateway run without Compose, the default public URL remains `http://pay.localhost:4000`.

## How a deposit works (redirect to the gateway's card page)

1. The app saves the billing address and a PENDING transaction, then calls `POST /v1/checkout-sessions`.
2. The app redirects the browser (303) to the session's `url`. The customer types the card on the gateway's page; the app never sees the number (BR-22).
3. The gateway charges the card and redirects the browser back to `returnUrl` with `session`, `status`, `ts` and `sig`.
4. The app checks `sig` (see Signing), then **always** confirms with `GET /v1/checkout-sessions/:id` before changing anything. The redirect only says "go and look"; the server-to-server answer is the truth.

`status` on the return is `succeeded`, `failed`, `cancelled` or `expired`. A card page expires after 330 seconds, the same as the checkout hold.

## Endpoints

Everything under `/v1/` must be signed. Bodies are JSON. Amounts are whole pence above zero. Every write needs an `idempotencyKey` (printable ASCII, up to 255 characters, for example `<bookingId>:DEPOSIT`).

| Method and path                    | Body                                                                       | Success                                                          | Errors                                                                                                                                 |
| ---------------------------------- | -------------------------------------------------------------------------- | ---------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------- |
| `POST /v1/checkout-sessions`       | `{ idempotencyKey, amountPence, currency?: 'GBP', reference?, returnUrl }` | 201 session                                                      | 400 `return_url_not_allowed`, `invalid_amount`, …                                                                                      |
| `GET /v1/checkout-sessions/:id`    |                                                                            | 200 session                                                      | 404 `not_found`                                                                                                                        |
| `POST /v1/charges`                 | `{ idempotencyKey, token, amountPence, reference? }`                       | 201 `{ status: 'SUCCEEDED', chargeRef, amountPence }`            | 402 `{ status: 'FAILED', failureCode }`, 404 `unknown_token`                                                                           |
| `POST /v1/refunds`                 | `{ idempotencyKey, chargeRef, amountPence }`                               | 201 `{ status: 'SUCCEEDED', refundRef, chargeRef, amountPence }` | 402 `{ status: 'FAILED', failureCode: 'refund_failed' }`, 404 `unknown_charge`, 422 `{ error: 'exceeds_refundable', refundablePence }` |
| `GET /v1/requests/:idempotencyKey` |                                                                            | 200 `{ idempotencyKey, operation, httpStatus, result }`          | 404 `not_found`: the request never arrived                                                                                             |
| `GET /health`                      |                                                                            | 200, unsigned                                                    |                                                                                                                                        |

A session is `{ id, status, amountPence, currency, reference, url, expiresAt, chargeRef, token, card: { brand, last4 }, failureCode }`. `status` is `OPEN`, `SUCCEEDED`, `FAILED`, `CANCELLED` or `EXPIRED`. `token` and `chargeRef` are set once paid. Store the token encrypted on the DEPOSIT row and the `chargeRef` as `gateway_tx_ref`.

Rules the gateway enforces:

- **Same key, same result.** Repeating a request with the same key and body returns the stored answer, with header `Idempotent-Replayed: true`, and never charges twice. Failures are stored too. The same key with a different body is refused: 409 `idempotency_key_reused`.
- **Refunds only against a charge,** and never more than what is left of that charge. A failed refund does not use any of it up. A refund larger than one charge must be split by the app (ERD §5, G-1).
- **Lookups answer at once,** even for a slow request. For a checkout session the lookup shows its current state.

## Signing

Requests: send `X-Gateway-Timestamp` (Unix seconds) and `X-Gateway-Signature`, the hex HMAC-SHA256 with `GATEWAY_SECRET` of:

```
<timestamp>.<METHOD>.<path with query>.<hex sha256 of the raw body, or of "" if none>
```

The gateway refuses (401) a missing or wrong signature, or a timestamp more than 300 seconds from its clock. Sign the exact bytes you send.

Return to the app: `sig` is the hex HMAC-SHA256 of `<ts>.RETURN.<session>.<status>`. Compare in constant time and refuse a `ts` more than 300 seconds old. `src/signing.js` has both, as `signRequest` and `verifyReturn`.

## Test cards

Any expiry in the future and any 3-digit security code. Any other card that passes the Luhn check succeeds.

| Card                  | Behaviour                                                                                                 | Tests                                                                             |
| --------------------- | --------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------- |
| `4242 4242 4242 4242` | Always succeeds                                                                                           | Happy path                                                                        |
| `4000 0000 0000 0002` | Declined on the card page; no token                                                                       | Deposit failure (F/C-1)                                                           |
| `4000 0000 0000 9995` | Succeeds, but the first reply to every request is `GATEWAY_SLOW_MS` late, including the return to the app | Unknown outcome then lookup (F/C-8); late payment after the hold lapses (F/C-6.2) |
| `4000 0000 0000 0341` | Card page succeeds; later charges on its token are declined                                               | Balance fails, booking becomes OUTSTANDING (F/C-4.1)                              |
| `4000 0000 0000 0259` | Card page succeeds; refunds of its charges fail                                                           | Failed refund completed outside the system (F/C-8)                                |

## Security

- Card numbers and security codes are checked, then discarded; only brand and last 4 are kept. Nothing is logged except method, path (IDs shortened) and status.
- The card page has no scripts, cannot be framed, is never cached, and its form may only post to itself and redirect to the two portals.
- The browser can only be sent back to `APP_BASE_URL` or `STAFF_BASE_URL` (no open redirect).
- Card page links are long random IDs, single-use and expire after 330 seconds.

## Tests

`npm test` from the repository root runs `gateway/tests/gateway.test.js`: one group per ERD §5 requirement, against a real gateway on a random port with a fake clock.
