# Bookings module

## Purpose and ownership

Bookings provides availability, checkout holds, allocation, booking transitions, customer
cancellation, technician work and garage-admin booking operations. It is owned by Pair 2: Tejas
and Calvin.

Relevant stories are US-BK-01 to US-BK-19. Core rules include BR-01 to BR-48, especially BR-04,
BR-07, BR-08, BR-12, BR-13, BR-17, BR-18, BR-23, BR-30, BR-31, BR-34, BR-37, BR-43 and BR-46;
transitions are TR-01 to TR-11.

## Scope and interfaces

Bookings owns booking state, availability, holds, bay/technician allocation and booking-side
locks. Payments owns gateway transactions and invoices; vehicles owns vehicle records; garage
owns settings and capacity; staff owns role changes. Modules call these public `index.js`
interfaces only.

T-22.1 (#57) publishes public interfaces in `index.js`: `find`, `get`, `reassign`,
`reschedule`, `cancelAsAdmin`, `markNoShow`, `flagForReassignment`,
`hasActiveBookingForVehicle`, `hasActiveBookingsAffecting` and `customerBlockers`.
Issue #39's `hasActiveBookingForVehicle(vehicleId, { db })` signature is preserved.
Canonical signatures and result types are in `index.js`; usage and transaction
requirements are in `docs/development/T-22.1-booking-contracts.md`.
`hasActiveBookingForVehicle` (T-22.1), `hasActiveBookingsAffecting` and
`customerBlockers` (T-22.2) are implemented through `repository.js` using BR-04
and the database clock (BR-45). The last two must be called inside the caller's
`withTransaction()`, after the caller's locks, and refuse otherwise.
`hasActiveBookingsAffecting` counts only active bookings that have not yet ended,
and reads booking times and weekdays (`operatingWeekdays`, ISO 1-7) in
`garage_config.time_zone`. `flagForReassignment` (T-94) lives in `admin-actions.js`, which `index.js` imports on
first call so the interface stays configuration-free: one transaction per booking, day
lock first, `chooseTechnician` for the move (holds count), otherwise TR-04. Call it after
the window is saved or the account disabled, never inside a transaction. Consumers must
propagate errors, never treat them as no active bookings.

T-98 builds `find` and `get` in `staff-reads.js`, which `index.js` imports on first call.
Both are GARAGE_ADMIN only and read-only. `find` validates the filters with
`bookingFiltersSchema` (unknown keys refused, registration normalised as vehicles does,
exact match) and sorts flagged first, then by start (BR-36). `{}` returns every booking,
in every status, unpaged. `get` adds the vehicle through `vehicles.getForStaff` (archived
vehicles too) and the note on the garage's own bookings only (BR-46); a missing or
malformed ID is a 404.

T-94 part 2 adds the other admin actions to `admin-actions.js`: `markNoShow`,
`cancelAsAdmin`, `reassign` and `reschedule`. Each is for GARAGE_ADMIN only (MS-BK-09),
refuses to run inside a caller's transaction, locks the booking's day (and a
reschedule's new day, earliest first) before reading the booking under a row lock, uses
guarded updates and audits in the same transaction (BR-44). Reasons are required, 1 to
500 characters.

- `markNoShow`: CONFIRMED, at or after start + CFG-15 by the database clock (TR-07).
- `cancelAsAdmin`: CONFIRMED or flagged, at any time, 0–100% (TR-10). The refund row
  is added in the cancel transaction and sent to the gateway after it commits; the
  booking stays cancelled whatever the refund does (BR-28).
- `reassign` and `reschedule`: CONFIRMED or flagged, and only before the start time
  (BR-36). Both end CONFIRMED (TR-05, BR-47). The chosen technician must be free
  (BR-06). A reschedule reuses checkout's `chosenSlot` (BR-01, BR-02, horizon from
  tomorrow), checks BR-07 without the booking itself, keeps its bay if free, otherwise
  `chooseBay` (BR-10), then takes the bay lock (BR-12).

T-39 adds the checkout hold (US-BK-02, W-13) inside the module: `service.startCheckout`,
`getHold` and `abandonHold`, with routes `POST /book/hold`, `GET /book/hold/:id` and
`POST /book/hold/:id/cancel`. `startCheckout` runs F/C-1 transaction 1: an account lock
first (`repository.lockCheckoutAccount`, so one account's checkouts never pass the BR-08
caps together), then the BR-07 and BR-08 checks, then `allocation.allocateHold`.
`allocateHold(db, input, { random })` (T-40) takes the BR-12 day and bay locks, re-checks
the slot, picks the bay and technician and inserts the hold, or throws `SlotTakenError`.
The choices are pure functions in `allocation.js`: `chooseBay` (BR-10, lowest free bay)
and `chooseTechnician` (BR-11: fewest booked minutes on the date, D-01, unexpired holds
included; ties by the injectable `random`, seeded in tests). Reuse them for moves and
late payments (T-42, T-94) rather than writing new ones. Hold timings are
`config.checkout` (CFG-09, CFG-10). These are internal, not exported from `index.js`.
Tests that need several real connections use `tests/helpers/own-schema.js`.

T-41 adds paying the deposit (US-BK-03, F/C-1) on W-13 and the confirmed page (W-14):
`service.payDeposit`, `completeDeposit` and `getHold`, with routes
`POST /book/hold/:id/pay` and `GET /book/hold/:id/return`. Pay runs one transaction
(hold still valid, BR-48 billing address saved through accounts, `payments.startDeposit`),
then opens the gateway card page outside it (BR-18). The return is a GET because the
gateway redirects the browser there (EC-37); it changes state only after
`payments.readDepositReturn` has checked the signature and asked the gateway. A success
takes the day lock, re-checks the hold and the technician, then confirms (TR-02) and issues
the invoice. A cancel or expiry on the card page counts as a decline (EC-38, TR-03). A
success after the hold lapsed, or with the technician no longer free, is the late payment
path (T-42.2, below). While the deposit is PENDING or
SUCCEEDED, Cancel on W-13 is refused (409). `getHold` returns a `view` for each of these
cases. Tests pass `paymentDeps` to `createApp` for a fake gateway.

T-42.2 adds the late payment path (BR-16, F/C-6.2) inside `completeDeposit`'s success
transaction, after the day lock: `settleLatePayment` and `findLateSlot` in `service.js`.
The booking's own slot is re-checked leaving the booking itself out, as for a reschedule
(BR-35): not a closed day (BR-01), no other active booking for the vehicle (BR-07), and a
bay and a technician free (BR-05). Its own bay and technician are kept when still free;
otherwise T-40's `chooseBay` and `chooseTechnician` pick new ones, the bay is locked after
the day (BR-12), and the move is audited as BOOKING_REALLOCATED. Then TR-02 with the
invoice (`repo.confirmLateHold`, reason LATE_PAYMENT). With nothing free, the booking
becomes EXPIRED (TR-03, reason LATE_PAYMENT_NO_SLOT), `payments.startDepositRefund` starts
a full refund in the same transaction, and `payments.sendDepositRefund` sends it after the
commit (BR-18). No invoice is issued, so there is no credit note. A booking that had
already expired is never brought back (EC-41): it is refunded. W-13 shows the `refunded`
view. The hold sweep (BR-20) is implemented by T-65.4 below.

T-43.2 is the vehicle locking agreement with vehicles (BR-43, the reference feature).
Booking creation calls `vehicles.lockForBooking(customerId, vehicleId, { db })` in its
own transaction: `startCheckout` after the account lock, and `completeDeposit`'s success
transaction before the day lock. It locks the vehicle row FOR SHARE and returns
undefined for a missing, foreign or archived vehicle: checkout refuses it (403), and a
deposit that lands for one is refunded (settleLatePayment, EC-42). Archiving locks the row FOR
UPDATE and then calls `hasActiveBookingForVehicle`, so the two always wait for each other
and the result is consistent (`tests/vehicle-lock.test.js`). Lock order everywhere:
checkout account, then vehicle, then day (earliest first), then bay (lowest first).

T-53 adds the customer's own cancellation (US-BK-04, US-BK-05, W-17) in `self-cancel.js`:
`getCancellation` and `cancelOwnBooking`, internal, with routes `GET` and
`POST /bookings/:id/cancel` in `my-bookings-routes.js`, the customer router mounted at
`/bookings`. One transaction takes the booking's row
lock, checks the status and the CFG-12 window by the database clock (BR-23), sets
CUSTOMER_CANCELLED (TR-08, TR-09) and starts the full deposit refund; the refund is sent
after the commit (BR-18), so its failure never undoes the cancellation (BR-28). There is no
day lock, because cancelling only frees a slot. After the window W-17 shows the garage's
contact details (BR-25). `route-helpers.js` holds what the two customer routers share.

T-54 adds My bookings (US-BK-07, W-15): `GET /bookings`, `my-bookings.js`. The customer comes
from the session only; the filters (`myBookingsSchema`: status, dates, and a plain-text search
of registration and service) are parameters. EXPIRED checkouts are listed only when that status
is chosen. `STATUS_LABELS` holds the customer's wording for each status.

T-55 adds one booking (US-BK-08, W-16): `GET /bookings/:id`, `booking-detail.js`. It shows the
snapshots, the payments module's `bookingAccount`, the service record once T-57 writes one, and
Cancel or the garage's contact details (BR-23, BR-25). It never reads the bay, the technician or
the garage's cancellation reason. Checkouts (PENDING_PAYMENT, EXPIRED) redirect to W-13, and
W-13/W-14 redirect here once a booking has moved on.

US-BK-09 adds the technician's read-only job list (W-26) and job information view
(the read-only portion of W-27): `GET /jobs` and `GET /jobs/:id`, confirmed in EC-48.
`technician-routes.js` is mounted by `app.js` behind STAFF and TECHNICIAN guards, after
the pending sign-in-code guard. Like the existing checkout router, the app imports this
router directly to keep `bookings/index.js` configuration-free. These reads stay internal;
the public `find` and `get` contracts remain GARAGE_ADMIN only.

`technician-service.js` validates the trusted actor before any query. Its repository
filters on the session technician ID in SQL, including individual job lookups. A missing,
malformed or reassigned job returns the same 403. Every load re-checks assignment, and
responses are private/no-store. The list filters by a validated day and optional existing
booking status; the default day uses the database clock in the configured garage time zone.

Fuel type comes from `vehicles.getForStaff` only after the scoped booking read, including
archived vehicles for historical work. Admin bookings have no linked vehicle: their escaped
admin note supplies vehicle and fuel information under BP-01/BR-46. Do not infer fuel type
by parsing free text. The explicit projection excludes money, account/customer profile
fields, ownership IDs and VIN. A failed read propagates; it is not an empty list.
The original read feature is documented in `docs/development/US-BK-09-technician-jobs.md`.

T-57.3 implements US-BK-10 on W-27: `POST /jobs/:id/complete` (EC-49), behind the same
STAFF/TECHNICIAN guards and global CSRF protection. `completion-service.js` validates
the session actor and locks the assigned booking, checking CONFIRMED and the database
start time (BR-37/45). It saves the service record and guarded TR-06 transition with
`payments.startBalance` and the audit events in one transaction. The gateway is called
after commit, then its outcome, balance state and invoice are recorded together in a
new transaction (BR-18/38). A failed charge leaves the work COMPLETED and OUTSTANDING;
an unknown outcome stays PENDING for F/C-8 and is never automatically retried.
See `docs/development/T-57.3-completion-balance.md`.

T-65.4 adds the SYSTEM scheduled sweep (F/C-6.1), exposed as `runScheduledSweep()`.
`src/jobs/scheduled-sweep.js` runs it every minute from server startup, without
overlapping runs in one process. The service reads PostgreSQL's clock, locks due
bookings with `FOR UPDATE SKIP LOCKED`, then checks the deposit through
`payments.depositState` in a fresh statement. A PENDING deposit is left for F/C-8.
Lapsed holds become EXPIRED (TR-03, clearing expires_at); overdue flagged bookings
become UNRESOLVED (TR-11), without an automatic refund or a balance-status change.
Each transition and SYSTEM audit event commits together. Tests inject a clock and
control timer ticks; the production public entry point accepts no clock override.
See `docs/development/T-65.4-scheduled-sweep.md`.

T-66 adds `reconcilePayments()` (F/C-8) in `reconcile-service.js`, run every minute by
`src/jobs/reconciliation.js`. Each payment PENDING longer than CFG-16 is looked up through
`payments.lookUpPayment`, and the answer goes through the same code as the original flow:
`applyDepositResult` (F/C-1, F/C-6.2) or `recordBalanceResult` (F/C-4), without an actor, so the
audit says SYSTEM. If the gateway is down the run stops and everything stays PENDING. Admin
bookings (BR-46) use the creator for checkout ownership and the garage for billing.
The staff gateway return lands before session middleware. Continue opens the protected,
signed return with the existing Strict cookie. Keep customer notes out of URLs and invoices.

T-100 publishes `listUpcoming(actor)` for the customer dashboard (W-07): the customer's own
CONFIRMED and REASSIGNMENT_REQUIRED bookings that have not ended, soonest first.

## Rules and testing

Availability responses contain only permitted dates/times. Booking validation, allocation and
insert run in one transaction with BR-12 lock order; vehicle checks must use a compatible
vehicle lock and reject archived vehicles. Gateway calls stay outside database transactions,
idempotency prevents duplicate charges, and all transitions use guarded updates and audit logs.

Tests must cover every US-BK acceptance criterion, BR/TR transitions, ownership, rate limits,
CSRF, concurrent booking/vehicle locking, payment boundaries and generic errors. Use injected
clock/random/database/gateway dependencies where specified. Cross-pair review and CI are required;
AI assistance must be declared.
