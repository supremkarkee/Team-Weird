# Accounts module

## Purpose and ownership

Accounts manages a signed-in customer's profile, email change and account deletion. It is owned
by Pair 1: Supreme and Ismail.

Relevant stories are US-ACC-01, US-ACC-02 and US-ACC-03. The module must apply NFR-SEC-01,
NFR-SEC-02, NFR-SEC-03, NFR-SEC-08 and NFR-SEC-13, plus BR-41 for deletion while bookings or
balances remain active.

## Scope and interfaces

The module owns customer-profile fields, current-password reauthentication for email changes,
confirmation of destructive actions and anonymisation/deletion orchestration. Identity owns
credentials and sessions; vehicles owns vehicle records; bookings and payments own the checks
for active bookings and outstanding money. Modules communicate only through public `index.js`
interfaces.

Implemented exports (T-41, BR-48): `getBillingDetails(customerId, { db? })` returns the
customer's name and saved billing address for checkout and invoices, and
`saveBillingAddress(customerId, address, { db })` saves the address entered at checkout,
inside the checkout transaction. Proposed email-change and deletion functions are pending
agreement and must not be documented with invented signatures.

Implemented on T-48.3 (US-ACC-01, W-18):

- `profileRouter` (exported) serves `/profile` on the customer portal, mounted in `app.js`
  behind `requirePortal('APP')` and `promptCustomerSignIn`; the router requires CUSTOMER.
- `service.getProfile` and `service.updateProfile` take the customer ID from `req.user.id`
  only (AC3). `validation.profileSchema` allows only full name (2-100), UK phone (stored as
  E.164) and billing address (optional, 1 to 300; empty is saved as NULL, EC-44). Each rule
  is a copy of identity's or bookings' and names its source. No audit event: ERD §7
  does not list profile changes.
- W-18 links to Change password (T-36.2). Change email (W-19) and Delete account (W-21) are
  added by T-49.3 and T-50.3.

## Rules and testing

The actor comes from `req.user`; request-body IDs and roles are ignored. Validate an allowlisted
input with shared validation, use parameterised SQL and transactions, rotate/revoke sessions
when required, and return generic errors. Account deletion must preserve booking, transaction,
invoice and vehicle history while applying the ERD anonymisation rules.

Tests must cover all three US-ACC stories, ownership and reauthentication, generic responses,
CSRF, session effects, BR-41 blocking and safe repeated/error paths. Cross-pair review and CI
are required before merging. AI assistance must be declared.
