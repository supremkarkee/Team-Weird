# Vehicles module

## Purpose and ownership

Vehicles lets an authenticated customer add, view, edit and archive vehicles for future
bookings. It is owned by Pair 1: Supreme and Ismail.

Relevant stories are US-VEH-01, US-VEH-02 and US-VEH-03; screens are W-08, W-09 and W-10. Apply
NFR-SEC-01, NFR-SEC-02, NFR-SEC-03 and NFR-SEC-08, and BR-43 when archiving.

## Scope and interfaces

This module is the reference feature: it follows `docs/reference-feature-vehicles.md` and uses
only the shared building blocks in `src/shared`.

- `index.js` publishes the customer `router` and the internal `getForStaff` read contract.
  `app.js` mounts the router at `/vehicles` behind `requirePortal('APP')`; `routes.js` applies
  `requireRole('CUSTOMER')` to every route; the app-wide CSRF check in `app.js` covers every
  POST. `getForStaff` is not an HTTP route.
- `service.js` exposes `listMyVehicles`, `addVehicle`, `getOwnedVehicle`, `updateVehicle`,
  `archiveVehicle` and `lockForBooking`. Errors are the shared `ValidationError`, `ForbiddenError` and `ConflictError`.
- `repository.js` exposes `listActiveByOwner`, `findById`, `findByIdForUpdate`,
  `findByIdForShare`, `findForStaff`, `insert`, `update` and `archive`, each taking an optional `db` (the pool or a transaction
  client).
- `getForStaff(vehicleId, { db })` is the internal staff read contract added by T95.1. It
  validates `vehicleId` as a UUID, returns the permitted vehicle fields including `fuelType`,
  returns `undefined` for an unknown ID, and includes archived rows for historical booking and
  service-history views. Malformed IDs throw `TypeError`; database errors propagate. Callers
  must enforce staff role and record-level permissions. The result excludes `ownerId` and
  `archivedAt`, and contains no customer account data.
- Templates are rendered as `vehicles/views/list.njk` and `vehicles/views/form.njk`.

Archiving calls the bookings contract `hasActiveBookingForVehicle(vehicleId, { db })` inside the
transaction that locks the vehicle row FOR UPDATE.

T-43.2 (BR-43) is the locking agreement with bookings: `lockForBooking(ownerId, vehicleId, { db })`
is published in `index.js` for booking creation. It needs the caller's transaction client,
locks the row FOR SHARE, and returns the vehicle, or undefined if it is missing, archived or
someone else's. Bookings calls it before its BR-12 day and bay locks. FOR SHARE and FOR UPDATE
wait for each other, so a vehicle is never archived while a booking for it is being created.
Tested in `src/modules/bookings/tests/vehicle-lock.test.js`.

T-50.3 (US-ACC-03) adds two functions for account deletion, published in `index.js` and
called by the accounts module inside its deletion transaction: `lockForOwnerDeletion(ownerId,
{ db })` locks every vehicle of the customer FOR UPDATE (in ID order), before the BR-41 check,
so it waits for any booking being created for them and blocks new ones; and
`archiveForOwnerDeletion(ownerId, { db })` archives them all and clears VIN and registration
(ERD §2). Both need the caller's transaction client.

No migration belongs here; issue #27 owns the schema.

## Rules and testing

The owner always comes from the session. Registrations are uppercase with no spaces, unique only
among active vehicles for one customer, and archived registrations may be re-added. Missing,
archived and foreign vehicles, and badly formed IDs, return the same generic 403, which the shared
error handler logs. Templates use autoescaping. Booking creation must take a compatible lock on
the vehicle row and reject archived vehicles.

Tests must cover every US-VEH acceptance criterion, ownership, duplicate scope, BR-43/409, CSRF,
portal/role guards, generic 403s and escaped output. AI assistance must be declared. T95.1 used
AI assistance to inspect the issue/specification, draft the least-privilege staff read contract,
and generate tests; the implementation was reviewed against the repository and specification
before verification.
