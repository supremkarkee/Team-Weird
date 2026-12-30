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
- W-18 links to Change password (T-36.2), to Change email next to the email (W-19,
  T-49.3) and to Delete my account (W-21, T-50.3).

## Rules and testing

The actor comes from `req.user`; request-body IDs and roles are ignored. Validate an allowlisted
input with shared validation, use parameterised SQL and transactions, rotate/revoke sessions
when required, and return generic errors. Account deletion must preserve booking, transaction,
invoice and vehicle history while applying the ERD anonymisation rules.

Tests must cover all three US-ACC stories, ownership and reauthentication, generic responses,
CSRF, session effects, BR-41 blocking and safe repeated/error paths. Cross-pair review and CI
are required before merging. AI assistance must be declared.

Implemented on T-49.3 (US-ACC-02, W-19, EC-45):

- `createProfileRouter({ securityLog, sendMail })` (replaces `profileRouter`) also serves
  `/profile/email`: the current password is checked first (REAUTH_FAILED if wrong), then
  "That is already your email.", then a taken address gets the same "check your new inbox"
  page with no link and no email (AC2). Otherwise the new address gets a 24-hour link.
- `createConfirmEmailRouter({ securityLog, sendMail })` serves `/confirm-email` on the
  customer portal, with no sign-in needed. The GET only shows a button; the POST switches the
  email, ends every session (`revokeAllSessionsForUser`), logs EMAIL_CHANGED and emails the
  old address a notice that never names the new one (AC4).
- `email-change-service.js` owns the flow and its emails; USER.email, EMAIL_TOKEN and the
  password check are identity's, used through identity's `index.js`.

Implemented on T-50.3 (US-ACC-03, W-21, BR-41, EC-46):

- `delete-routes.js`: `createDeleteAccountRouter({ securityLog })`, mounted by app.js at
  `/profile/delete` (before `/profile`) behind `requirePortal('APP')` and
  `promptCustomerSignIn`; the router requires CUSTOMER. `accountDeletedPage` is
  `/account-deleted`. app.js imports this file directly, not through `index.js`, so bookings
  (which imports the accounts index for billing) does not also load identity, vehicles and
  payments.
- W-21 shows what is deleted and kept. If BR-41 blocks deletion (an active booking, including
  a live checkout hold, or a balance owed) it says why and shows no form.
- `delete-service.js` `deleteAccount(customerId, password, deps)`: the password is checked
  first, outside the transaction (identity `checkCurrentPassword`, REAUTH_FAILED if wrong).
  Then one transaction, in this lock order: `vehicles.lockForOwnerDeletion` (so no booking
  for the customer's vehicles can be created or confirmed meanwhile, T-43.2), identity
  `lockUserForDeletion`, the profile row, `bookings.customerBlockers` (BR-41), then
  `payments.purgeTokensForCustomer`, `vehicles.archiveForOwnerDeletion`, the profile
  overwrite, identity `anonymiseCustomerUser` (email placeholder, no password, DELETED, open
  email links cancelled, every session ended) and a SESSION_REVOKED security event. Any
  failure rolls everything back.
- Profile after deletion: name "Deleted customer", phone empty, billing address NULL,
  `anonymised_at` set. Bookings, transactions and invoices stay (AC3). No audit event: ERD §7
  has no action for it.

Implemented on T-100 (W-07, US-BK-07, US-VEH-02):

- `dashboard-routes.js`: `createCustomerDashboardRouter()`, mounted by app.js at `/dashboard` behind
  `requirePortal('APP')` and `promptCustomerSignIn`; the router requires CUSTOMER. Read only: it
  shows `bookings.listUpcoming(req.user)` and `vehicles.listMyVehicles(req.user.id)`. app.js
  imports this file directly, for the same reason as `delete-routes.js`.
- Customers land here after signing in, unless they came from another page (US-PUB-02). app.js
  sets `customerNavigation`, which `layouts/customer.njk` shows on every customer page.
