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
same `db` (BR-12). Settings changes (T-23.1)
and recording unavailability are not implemented yet.

## Rules and testing

Keep Europe/London business-day evaluation, 09:00–17:00 hours, Mon–Fri, four active bays and
the 60-day horizon aligned with the booking specification. Service durations are 60, 120 or
180 minutes and prices are positive integer pence. Changes that break active bookings are
refused; unavailability follows technician reassignment rules. Use parameterised SQL,
transactions and the BR-12 lock order for calendar/bay rows.

Tests must cover configuration constraints, service/bay changes, closure and unavailability
rules, active-booking protection, role/ownership checks, CSRF, audit events and safe errors.
Cross-pair review and CI are required. AI assistance must be declared.
