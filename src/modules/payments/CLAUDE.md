# Payments module

## Purpose and ownership

Payments manages gateway transactions, deposits, balances, refunds, invoices, reconciliation
and payment monitoring. It is owned by Pair 2: Tejas and Calvin.

Relevant stories are US-BK-03, US-BK-04, US-BK-13, US-BK-14 and US-BK-15, plus US-GAD-02 and
US-STF-06. Apply BR-13, BR-15 to BR-19, BR-22, BR-27, BR-28, BR-38 and BR-39, and NFR-SEC-02,
NFR-SEC-06, NFR-SEC-11, NFR-SEC-12 and NFR-SEC-16.

## Scope and interfaces

Payments owns payment transaction state, gateway calls, idempotency keys, invoice/credit-note
records and reconciliation queues. Bookings owns booking state and calls payments through
public `index.js`; operations and staff consume payment views through their own public
interfaces. Raw card data never reaches this module and gateway tokens remain protected.

T-22.1 (#57) publishes `purgeTokensForCustomer(customerId, { db })` in `index.js`
for account deletion (US-ACC-03). It now clears only that customer's DEPOSIT token
column through the repository, using the caller's active shared transaction.
It returns no token data, preserves financial records and is safe to call twice.
T-50 owns authorisation, password confirmation, BR-41 checks and commit/rollback.
Callers must propagate purge errors so deletion rolls back.
See its JSDoc and `docs/development/T-22.1-booking-contracts.md` for the contract.
Implementation and tests: `docs/development/US-ACC-03-purge-card-tokens.md`.
T-21.1 keeps `createGatewayClient`, `createIdempotencyKey`, `GatewayError` and
`createTokenCrypto` internal to payments. Payment services and tests import the
local `gateway-client.js` and `crypto.js` files directly; these helpers must not be
re-exported from `index.js` or imported by other application modules. T-41 publishes
the deposit and deposit refund (below); T-57.3 publishes the balance operation and
T-64 the garage admin's money actions. Pass shared
config to the internal factories; imports remain configuration-free.
Only `gateway-client.js` may make gateway HTTP
requests. It follows `gateway/README.md`, signs requests, never retries money calls
and refuses HTTP work inside shared `withTransaction()` using the async transaction
context. The token helper uses AES-256-GCM and a separate 32-byte hex config key.
See `docs/development/T-21.1-gateway-client.md` for methods, error semantics and
phase boundaries. Reconciliation (F/C-8) is T-66, below.

T-41 publishes the deposit and the deposit refund in `index.js`, each in BR-18's three
steps: a PENDING row inside the caller's transaction, the gateway call outside any
transaction, then the outcome in a transaction.

- Deposit: `startDeposit`, `openDepositCheckout`, `readDepositReturn` (returns `settle` or
  `fail` for the caller to run with its own booking change) and `depositState`.
- Deposit refund: `startDepositRefund` (in the cancel transaction; `percent` 1 to 100,
  rounded to the penny; null when no deposit was paid) and `sendDepositRefund` (after the
  commit; SUCCEEDED with a credit note, FAILED for the admin queue, or UNKNOWN, which leaves
  the row PENDING for F/C-8). `depositRefundState` (T-53) says where it stands, for W-17.
- `bookingAccount(bookingId)` (T-55): what a booking has been paid and refunded, and its
  invoices and credit notes in full, for W-16. It holds the customer's name and address, so
  the caller must check ownership first.

Invoices and credit notes are numbered INV-000001 and CN-000001 from two sequences (ERD §5
change log, 22 Dec 2026). A credit note copies the snapshots of the invoice it reverses.
The card token is encrypted before it is stored and never leaves this module (BR-22).

T-57.3 publishes `startBalance(input, { db })` for US-BK-10/F/C-4. It inserts the
PENDING BALANCE row inside bookings' completion transaction and returns a memoised
send capability only for a newly inserted row. Call send after commit; it charges
the original deposit token without exposing it. A known outcome returns a recorder
for the caller's next transaction, alongside the booking balance change. Success
issues the balance invoice from the deposit invoice's snapshots; failure leaves
OUTSTANDING; unknown results stay PENDING for F/C-8 without a retry. Gateway and
token helpers stay internal. See `docs/development/T-57.3-completion-balance.md`.

T-96 publishes read-only money lists for other pairs' screens (US-GAD-02), in
`listings.js` behind `index.js`. Each checks the caller's role itself:

- `listTransactions({ limit, offset }, actor)`: newest first, 50 a page by default, at
  most 200, with `hasMore`. GARAGE_ADMIN (W-37) or TECH_ADMIN (W-42).
- `listInvoicesForBooking(bookingId, actor)`: W-31, in the order issued. GARAGE_ADMIN.
- `listOutstandingBalances(actor)`: bookings with `balance_status` OUTSTANDING, soonest
  first, with the last failed balance charge (W-37, F/C-4.1). GARAGE_ADMIN.
- `listFailedRefunds(actor)`: FAILED refunds that no external refund replaces (ERD G-3),
  oldest first (W-37, F/C-8). GARAGE_ADMIN.

W-28's counts are the lengths of the two queues. The queues read the booking's start,
registration and balance, never change it. No list returns a card token or a customer's
name, address or contact details: a screen that needs those asks bookings.

T-64 publishes the money actions for Pair 3's screens, in `admin-service.js`. Each checks the
role itself and owns its transactions, so callers must not wrap them in one:

- `goodwillAccount(bookingId, actor)` and `refundGoodwill(bookingId, { refundPercent, reason,
expectedRefundablePence }, actor)`: W-38, US-BK-14, F/C-2.3. The cap is checked under the
  booking's row lock. PENDING refunds, and FAILED ones nothing replaces yet, count against it.
  One SERVICE_REFUND row per charge, balance first, keyed booking + SERVICE_REFUND + sequence.
  `expectedRefundablePence` is compared only; it stops a double-click refunding twice (BR-17).
- `settleManually(bookingId, { externalReference }, actor)`: US-BK-15, F/C-4.1. The one place
  this module changes a booking: `balance_status` OUTSTANDING to SETTLED, never `status`.
- `gatewayStatus(actor)`: W-42, US-STF-06. TECH_ADMIN only.

T-66 adds reconciliation (F/C-8), in `reconcile-service.js`. `listUnresolvedPayments` finds
transactions PENDING longer than `RECONCILE_AFTER_MINUTES` (CFG-16) and `lookUpPayment` asks the
gateway about one, by its key. It is a lookup, never a second attempt. A request the gateway never
received is FAILED (`NOT_FOUND`). Refunds are recorded here; deposits and balances change a
booking, so `bookings.reconcilePayments` applies those. Nothing else should call the two.

`recordExternalRefund(transactionId, { externalReference }, actor)` (GARAGE_ADMIN, W-37) records a
FAILED refund the garage made outside the system: a new SUCCEEDED row with no key replaces it (ERD
G-3) and it leaves `listFailedRefunds`.

A deposit for a booking that is not going ahead keeps no card token: nothing can be charged to it.

## Rules and testing

Compute prices and deposits server-side in integer pence. Keep gateway calls outside open
transactions, use idempotency, separate booking state from money state, cap refunds at the
gateway-collected amount, and audit every payment transition. Never log card data, passwords,
session IDs, gateway tokens or emailed codes.

Tests must cover payment success/failure, late holds, idempotency, refund limits, reconciliation,
invoice creation, manual settlement, SQL parameterisation and sensitive-data exclusion. Use an
injected gateway/database in independent tests. Cross-pair review and CI are required, and AI
assistance must be declared.
