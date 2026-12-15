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
for account deletion (US-ACC-03). It is a stub rejecting with
`ERR_NOT_IMPLEMENTED`; callers must roll back rather than claim token removal.
See its JSDoc and `docs/development/T-22.1-booking-contracts.md` for the contract.
Charge, refund, invoice and reconciliation interfaces remain unpublished.

## Rules and testing

Compute prices and deposits server-side in integer pence. Keep gateway calls outside open
transactions, use idempotency, separate booking state from money state, cap refunds at the
gateway-collected amount, and audit every payment transition. Never log card data, passwords,
session IDs, gateway tokens or emailed codes.

Tests must cover payment success/failure, late holds, idempotency, refund limits, reconciliation,
invoice creation, manual settlement, SQL parameterisation and sensitive-data exclusion. Use an
injected gateway/database in independent tests. Cross-pair review and CI are required, and AI
assistance must be declared.
