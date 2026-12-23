# Purge card tokens on account deletion

US-ACC-03 AC2/3 and ERD Section 5 require removing stored gateway tokens while
keeping bookings, transactions and invoices. The public contract remains:

```js
await payments.purgeTokensForCustomer(customerId, { db });
```

This replaces the T-22.1 stub. The public entry point delegates lazily to the
payments service. The service validates the customer UUID with Zod/shared
validation and uses the existing transaction guard. SQL stays in the payments
repository. No dependency, migration, route, screen or new public helper is added.

## Behaviour and caller responsibilities

T-50 obtains the customer ID from the trusted session, performs authorisation,
password reauthentication and BR-41 blocker checks, then supplies its existing
`withTransaction()` client. The purge refuses calls outside an active shared
transaction or without a query-capable connection. It does not open a separate
transaction, fall back to the pool, commit or roll back the caller's work.

The UPDATE joins `payment_transaction.booking_id` to `booking.id` and filters on
`booking.customer_id = $1` and transaction type DEPOSIT. It sets only
`gateway_payment_token_encrypted` to NULL where a value remains. There is no
payment-status filter: all stored DEPOSIT tokens for that customer are removed.
Other customers and admin bookings (customer_id NULL) are unaffected. Already
cleared tokens and customers without bookings are no-ops.

No token is read, returned, decrypted, logged or sent to the gateway. The result
is `Promise<void>`. Transaction amounts, statuses, references, timestamps and
invoice snapshots remain unchanged. There is no new audit event: this task only
implements the specified purge; account deletion owns its surrounding workflow.

Database errors propagate unchanged so the account service can roll back the
whole deletion. UUID validation failures use shared `ValidationError`; missing
transaction context/connection fails with `TypeError`. The public import remains
configuration-free; actual execution uses the app's normal configuration without
initialising gateway or token-encryption dependencies.

## Verification

`purge-tokens.test.js` uses PostgreSQL in an isolated, empty test schema created
by the existing test helper. It verifies the test database before setup and drops
the schema after the suite. Every test's synthetic rows are also rolled back.
Coverage includes:

- Customer isolation across multiple bookings and DEPOSIT rows, including
  SUCCEEDED, FAILED and PENDING rows, and already-cleared tokens.
- Preservation of other customers' tokens and admin-booking tokens.
- Preservation of complete booking, transaction and invoice/credit-note history.
- Repeat calls and customers without bookings.
- Rolling the purge back through a savepoint in the caller's transaction.
- Rejection outside a shared transaction and rejection of malformed UUIDs.

The repository unit tests check the parameterised customer boundary, absence of
token results and propagation of database failures. The obsolete contract test
expecting ERR_NOT_IMPLEMENTED was removed; public import/export smoke checks stay.

Run the unit/import checks without a database:

```text
node --test src/modules/payments/tests/purge-tokens-repository.test.js tests/booking-contracts.test.js
```

For database tests, start Docker Desktop and the db service, then use the existing
safe test runner, which selects TEST_DATABASE_URL and applies test migrations:

```text
docker compose up -d db
docker compose run --rm --no-deps app npm test -- src/modules/payments/tests/purge-tokens.test.js src/modules/payments/tests/purge-tokens-repository.test.js tests/booking-contracts.test.js
```

Verification on 23 December 2026: the developer's Docker run passed all 11
targeted tests (7 PostgreSQL checks, 2 repository unit tests and 2 public-interface
smoke checks), with 0 failures. Prettier completed successfully and repository
ESLint passed in the same run. Agent-side syntax and `git diff --check` checks
also passed. The agent could not access Docker's API directly; Docker results
were confirmed from the developer-provided terminal output. Full-suite CI and
cross-pair review remain pending.

OpenAI Codex assisted with implementation, tests and documentation. Cross-pair
review and explaining the implementation are required before merge.
