# Vehicles module

## Purpose and ownership

Vehicles lets an authenticated customer add, view, edit and archive vehicles for future
bookings. It is owned by Pair 1: Supreme and Ismail.

Relevant stories are US-VEH-01, US-VEH-02 and US-VEH-03; screens are W-08, W-09 and W-10. Apply
NFR-SEC-01, NFR-SEC-02, NFR-SEC-03 and NFR-SEC-08, and BR-43 when archiving.

## Scope and interfaces

PR #46 implements and documents the module. Its public exports are:

- `createVehiclesModule({ db, withTransaction, bookings, csrfProtection, requireCustomerGuard, securityLog })`.
- `createVehicleRepository({ db })`, exposing `listActiveByOwner`, `findById`,
  `findByIdForUpdate`, `insert`, `update` and `archive`.
- `createVehicleService({ repository, withTransaction, bookings, securityLog })`, exposing
  `listMyVehicles`, `addVehicle`, `getOwnedVehicle`, `updateVehicle` and `archiveVehicle`.
- `createVehicleRouter({ service, csrfProtection, requireCustomerGuard })`.
- `vehicleSchema`, `validateVehicleInput`, `normalizeRegistration`, `FUEL_TYPES`,
  `TRANSMISSION_TYPES` and `vehicleFieldNames`.

The repository accepts the shared #33 database/client interface. Archiving calls the #39 public
booking contract `hasActiveBookingForVehicle(vehicleId, { db })`; if it is unavailable, the
service fails closed. No migration belongs here; issue #27 owns the vehicle schema.

## Rules and testing

The owner always comes from the session. Registrations are uppercase/no-whitespace, unique only
among active vehicles for one customer, and archived registrations may be re-added. Missing,
archived and foreign vehicles return the same generic 403. Every POST has CSRF protection and
templates use autoescaping. Vehicle archive locks its row; booking creation must take a
compatible lock and reject archived vehicles.

Tests must cover every US-VEH acceptance criterion, ownership, duplicate scope, BR-43/409,
transaction rollback, CSRF, portal/role guards, generic 403s and escaped output. Independent
tests may inject repositories and bookings; PostgreSQL integration requires the actual #27
migrations. AI assistance must be declared.
