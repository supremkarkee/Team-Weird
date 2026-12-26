# Operations module

## Purpose and ownership

Operations provides garage-admin operational search, booking queues, schedules and administrative
actions. It is owned by Pair 3: Meason and Alvan.

Relevant stories are US-GAD-01, US-GAD-03, US-BK-12, US-BK-13, US-BK-14, US-BK-15 and US-BK-16.
It must respect BR-26, BR-27, BR-31, BR-36, BR-39, BR-40 and BR-47, while booking and payment
state changes remain in their owning modules.

## Scope and interfaces

Operations owns staff-facing searches, queues, schedule views and orchestration of admin actions.
Bookings owns booking transitions and allocation; payments owns refunds, settlements and
invoices; garage owns configuration; staff owns roles and logs. Operations communicates with
each through public `index.js` interfaces and never imports internal repositories.

T-45.2 (#82) exports `createDashboardRouter(db)` for the staff home (`GET /`, W-28).
Keep it after the sign-in code guard and before the existing home handlers. Only a fully
signed-in GARAGE_ADMIN on STAFF sees the dashboard; all other visitors fall through.

W-28 is read-only. Get today's Europe/London date from PostgreSQL (BR-45). Use the public
`bookings.find` twice: all REASSIGNMENT_REQUIRED bookings in BR-36 order, then today's
inclusive day range in chronological order. Show only counts from the public payments
listings. Never substitute zero for a rejected read. No search, schedule editor or booking
actions are part of this dashboard. See [T-45.2](../../../docs/development/T-45.2-admin-dashboard.md).

W-29 publishes `createDayScheduleRouter({ db })` from `index.js` for the application to mount
at `GET /schedule`. The mount requires the staff portal and `GARAGE_ADMIN`; the service also
checks the trusted session actor. Its only input is an optional `day` in YYYY-MM-DD format.
An omitted or empty day uses the database clock in `garage_config.time_zone` (BR-45, CFG-01).

The schedule reads `garage.getSettings`, `garage.listActiveBays`, `garage.listClosedDays`,
`bookings.find({ fromDay: day, toDay: day }, actor)` and `staff.listActiveTechnicians` through
their public interfaces. Explicit closure dates and non-operating weekdays render as closed.
Open days show a bay/hour grid with technician, service snapshot and status. No booking or
payment state changes are made. Search, queue and action signatures are still unpublished.

The grid keeps every returned booking, including historical statuses, and puts overlapping
records on separate rows within their bay. Retired bays and times outside current opening
hours remain visible when referenced by a booking. The existing staff interface supplies
active technicians only: unavailable names display as `Technician no longer active`, without
exposing IDs or widening the staff interface. This limitation is documented for review.

## Rules and testing

T-60.3 (#98): W-31 posts to /admin/bookings/:bookingId/no-show with CSRF protection.
Show the control only for CONFIRMED and enable it at start + CFG-15 by the DB clock.
Only bookings.markNoShow may perform TR-07. See [T-60.3](../../../docs/development/T-60.3-no-show.md).

W-31 (#100) opens from W-30 via GET /admin/bookings/:bookingId. Use bookings.get
(including the T-95 vehicle projection) and payments.listInvoicesForBooking. Read only
BOOKING audit events for the authorised ID; never query security logs or expose raw
audit details. See [T-62.3](../../../docs/development/T-62.3-admin-booking-detail.md).

W-30 (#99): staff GARAGE_ADMIN only at GET /admin/bookings. Validate the query and use
bookings.find with the trusted actor. Never interpolate filters into SQL or expose raw rows.
See [T-61.3](../../../docs/development/T-61.3-booking-search.md).

Every search input is validated and parameterised. Staff role and record ownership are checked
server-side, customer data is limited to the operational need, and portal/CSRF/error controls
come from shared middleware. Admin cancellation requires a reason and permitted refund range;
technician unavailability and flagged bookings invoke the booking module rather than changing
booking state locally. Audit events follow ERD Section 7.

Tests must cover US-GAD-01/03, the listed booking-admin stories, filters and SQL injection,
ownership and role denial, guarded transitions, audit logging, CSRF, escaped output and generic
errors. Cross-pair review and CI are required. AI assistance must be declared.

## T-69.4 · W-37 payments (US-GAD-02)

The dashboard router guards GET /admin/payments with STAFF and GARAGE_ADMIN.
payments-service.js checks the actor again and uses only the public payments
listTransactions, listInvoicesForBooking, listOutstandingBalances and listFailedRefunds
interfaces. Keep the display projection explicit: never forward raw transaction objects.
Document links show a booking-scoped summary. Mark settled links to the existing #186
confirmation workflow. The CSRF-protected refund form delegates to #187 recordExternalRefund.
Never accept a client amount or retry a payment from this dashboard.
