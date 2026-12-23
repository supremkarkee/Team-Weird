# Garage module

## Purpose and ownership

Garage manages garage configuration, service types, bays, closure dates and technician
unavailability. It is owned by Pair 3: Meason and Alvan.

Relevant stories are US-BK-11, US-BK-17 and US-BK-18. Configuration follows CFG-01 to CFG-08
and CFG-15; capacity and availability changes must obey BR-31 to BR-36 and BR-47 where
applicable.

## Scope and interfaces

Garage owns GARAGE_CONFIG, SERVICE_TYPE, BAY, CALENDAR_DAY and technician-unavailability
operations. Bookings consumes its public `index.js` for availability, capacity and service
data; staff owns staff roles; operations owns operational dashboards. No module imports another
module's repository or service directly.

Implemented exports (T-24.1, #59), documented in `index.js`: `listActiveServices`, `getSettings`,
`listActiveBays`, `listClosedDays`, `listUnavailability`, `lockDays` and `lockBays`. Call `lockDays`
first, then `lockBays` if needed, inside the caller's transaction, then read availability with the
same `db` (BR-12).

T-44.2 (#80, US-BK-11, W-35) records technician unavailability at `/settings/unavailability`
(GARAGE_ADMIN on the staff portal, CSRF-protected). `unavailability-validation.js` takes
London date-times (refusing a clock-change minute that is skipped or repeated) and the
categories Leave, Training and Other only, never free text. `saveUnavailability` in
`unavailability-service.js` locks the affected days inside the allocation horizon (BR-12),
checks the technician is active, inserts the window only if its end is still in the future
by the database clock (BR-32), and audits UNAVAILABILITY_RECORDED in the same transaction.
After that commits it calls `bookings.flagForReassignment(technicianId, window, actor,
{ requestId })` (T-94), which moves or flags each affected CONFIRMED booking in its own
transaction (BR-33, F/C-3). Garage never changes booking rows itself. The admin sees the
moved and flagged totals. If T-94 fails part-way, the window stays saved, the admin is warned
that some bookings may already have changed. Log the server-generated request ID and an
allowlisted error name (otherwise `UnknownError`); only PostgreSQL errors may include
the fixed database class and a validated SQLSTATE. Never log raw exceptions. Use the same
`req.id` (BR-44) for the save, every T-94 audit event and the warning log.

## Rules and testing

Keep Europe/London business-day evaluation, 09:00–17:00 hours, Mon–Fri, four active bays and
the 60-day horizon aligned with the booking specification. Service durations are 60, 120 or
180 minutes and prices are positive integer pence. Changes that break active bookings are
refused; unavailability follows technician reassignment rules. Use parameterised SQL,
transactions and the BR-12 lock order for calendar/bay rows.

Tests must cover configuration constraints, service/bay changes, closure and unavailability
rules, active-booking protection, role/ownership checks, CSRF, audit events and safe errors.
Cross-pair review and CI are required. AI assistance must be declared.
