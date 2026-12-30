/**
 * T-22.1 / #57: public booking contracts for other pairs.
 * Implemented: hasActiveBookingForVehicle (T-22.1), hasActiveBookingsAffecting and
 * customerBlockers (T-22.2), and the admin actions reassign, reschedule, cancelAsAdmin,
 * markNoShow and flagForReassignment (T-94), and find and get (T-98). Every booking
 * contract is now built. Consumers must propagate rejection, never treat it as an empty
 * result or permission to archive, delete or reduce capacity.
 * Importing this module does not load configuration or open a database pool.
 */

import { isInTransaction } from '../../shared/transaction-context.js';
import * as repo from './repository.js';

/**
 * T-65.4 / F/C-6.1: SYSTEM-only background work; no HTTP route or caller-supplied clock.
 * Expires lapsed holds without a PENDING deposit and marks overdue flags UNRESOLVED.
 * Owns its transaction and audit events; imports no configuration until called.
 * @returns {Promise<{expired: number, unresolved: number, skippedPayments: number}>}
 */
export async function runScheduledSweep() {
  return (await import('./sweep-service.js')).runScheduledSweep();
}

/**
 * T-66 / F/C-8: SYSTEM-only background work, like runScheduledSweep; no HTTP route. Finds out
 * from the gateway what happened to payments PENDING longer than CFG-16 and applies the answer:
 * a deposit confirms, expires or refunds its booking (F/C-1, F/C-6.2), a balance becomes SETTLED
 * or OUTSTANDING (F/C-4), a refund succeeds or joins the failed refunds queue. It only looks
 * payments up; it never charges or refunds a second time. Owns its transactions.
 * @param {{ paymentDeps?: object }} [options] for tests only
 * @returns {Promise<{ resolved: number, waiting: number, failed: number }>} `waiting` stay
 *   PENDING for the next run; `failed` hit an error, which was logged
 */
export async function reconcilePayments(options) {
  return (await import('./reconcile-service.js')).reconcilePayments(options);
}

/**
 * Trusted identity from req.user, never from form data (NFR-SEC-01/02).
 * @typedef {object} Actor
 * @property {string} id User UUID.
 * @property {string} role Validated session role.
 */

/**
 * A shared pool or transaction client; only query(text, values) is required.
 * Type-only reference: importing the contracts does not import pg at runtime.
 * @typedef {Pick<import('pg').PoolClient, 'query'>} Database
 */

/**
 * Optional connection for reads. Omission will use the shared pool when built.
 * @typedef {object} ReadOptions
 * @property {Database} [db] Existing pool or transaction client.
 */

/**
 * Required caller transaction for checks performed before a protected change.
 * @typedef {object} TransactionOptions
 * @property {Database} db Client supplied by shared withTransaction().
 */

/**
 * Existing ERD Section 4 booking states, not new workflow states.
 * @typedef {'PENDING_PAYMENT'|'CONFIRMED'|'REASSIGNMENT_REQUIRED'|'COMPLETED'|'NO_SHOW'|'CUSTOMER_CANCELLED'|'CANCELLED_ADMIN'|'EXPIRED'|'UNRESOLVED'} BookingStatus
 */

/**
 * Operational search result (US-GAD-01 AC1, ERD Section 4). Times are ISO 8601
 * strings with an explicit offset; day is YYYY-MM-DD in the garage time zone.
 * No payment tokens, credentials, customer contact details or admin notes.
 * @typedef {object} BookingSummary
 * @property {string} id Booking UUID.
 * @property {string} day Garage-local date.
 * @property {string} startAt Start instant.
 * @property {string} endAt End instant.
 * @property {string} serviceNameSnapshot Booked service name (BR-30).
 * @property {string} technicianId Assigned staff UUID.
 * @property {number} bayNumber Assigned bay number.
 * @property {BookingStatus} status Booking lifecycle state.
 * @property {'AWAITING_DEPOSIT'|'DEPOSIT_PAID'|'SETTLED'|'OUTSTANDING'} balanceStatus Money lifecycle state.
 * @property {string|null} registrationSnapshot Null for admin bookings.
 */

/**
 * Vehicle details allowed on operational booking detail (US-GAD-01 AC2, ERD 2).
 * @typedef {object} VehicleDetails
 * @property {string} id Vehicle UUID.
 * @property {string|null} registrationNumber Cleared on account deletion.
 * @property {string} make Vehicle make.
 * @property {string} model Vehicle model.
 * @property {number} manufactureYear Year of manufacture.
 * @property {'PETROL'|'DIESEL'|'HYBRID'|'ELECTRIC'} fuelType Fuel type.
 * @property {'MANUAL'|'AUTOMATIC'|null} transmission Optional transmission.
 * @property {number|null} mileage Last known mileage.
 * @property {string|null} vin Optional VIN; cleared on account deletion.
 */

/**
 * @typedef {BookingSummary & {vehicle: VehicleDetails|null, adminNote: string|null}} BookingDetails
 * adminNote is disclosed only to a garage admin under ERD Section 4; it is
 * null for customer bookings. Vehicle is null for admin bookings.
 */

/**
 * US-GAD-01 AC1 search filters. Dates are inclusive garage-local YYYY-MM-DD.
 * Supplied filters are combined with AND; omission adds no constraint.
 * Registration is matched against the booking's registration snapshot.
 * @typedef {object} BookingFilters
 * @property {string} [fromDay] First date.
 * @property {string} [toDay] Last date.
 * @property {BookingStatus} [status] Booking state.
 * @property {string} [technicianId] Assigned staff UUID.
 * @property {number} [bayNumber] Assigned bay number.
 * @property {string} [registrationNumber] Registration, normalised like vehicles.
 */

/**
 * Search operational bookings as GARAGE_ADMIN (US-GAD-01, US-BK-12).
 * Results put REASSIGNMENT_REQUIRED first, then startAt ascending (BR-36).
 * Filters are validated (unknown ones refused, 400) and passed as parameters (US-GAD-01 AC3).
 * @param {BookingFilters} filters Search criteria; use {} for all permitted records.
 * @param {Actor} actor Trusted session identity; service must enforce GARAGE_ADMIN.
 * @param {ReadOptions & {activeOnly?: boolean}} [options] Optional database connection and active booking restriction (T-58.3).
 * @returns {Promise<BookingSummary[]>} Matching bookings, or [] when none match.
 */
export async function find(filters, actor, options = {}) {
  // T-98: loaded on first use, so importing this module stays configuration-free.
  const reads = await import('./staff-reads.js');
  return reads.find(filters, actor, options);
}

/**
 * Read operational booking detail as GARAGE_ADMIN (US-GAD-01 AC2, ERD 2/4).
 * Throws ForbiddenError for a disallowed actor and NotFoundError for a missing or
 * malformed booking ID; it never returns a raw database row.
 * @param {string} bookingId Booking UUID.
 * @param {Actor} actor Trusted session identity; service must enforce GARAGE_ADMIN.
 * @param {ReadOptions} [options] Optional shared database connection.
 * @returns {Promise<BookingDetails>} Booking and permitted vehicle/note details.
 */
export async function get(bookingId, actor, options = {}) {
  const reads = await import('./staff-reads.js');
  return reads.get(bookingId, actor, options);
}

/**
 * Reassign a CONFIRMED or REASSIGNMENT_REQUIRED booking (US-BK-12, BR-35/47).
 * T-94 must check GARAGE_ADMIN, technician availability, guarded transitions,
 * BR-12 locks and BR-44 audit. The operation owns its transaction.
 * @param {string} bookingId Booking UUID.
 * @param {{technicianId: string, reason: string}} input Chosen technician and audit reason.
 * @param {Actor} actor Trusted GARAGE_ADMIN identity.
 * @returns {Promise<void>} Resolves only after the change commits.
 */
export async function reassign(bookingId, input, actor) {
  const actions = await import('./admin-actions.js');
  return actions.reassign(bookingId, input, actor);
}

/**
 * Move a CONFIRMED or REASSIGNMENT_REQUIRED booking (US-BK-12, BR-35/47).
 * startAt is an ISO 8601 instant with explicit offset. Duration comes from the
 * booking snapshot, not the caller. F/C-3.1 checks the chosen technician, keeps
 * the bay if free, otherwise allocates under BR-10. T-94 owns the transaction,
 * full scheduling validation, ordered old/new day locks and audit.
 * @param {string} bookingId Booking UUID.
 * @param {{startAt: string, technicianId: string, reason: string}} input New start, chosen technician and audit reason.
 * @param {Actor} actor Trusted GARAGE_ADMIN identity.
 * @returns {Promise<void>} Resolves only after the change commits.
 */
export async function reschedule(bookingId, input, actor) {
  const actions = await import('./admin-actions.js');
  return actions.reschedule(bookingId, input, actor);
}

/**
 * Cancel as GARAGE_ADMIN (US-BK-13, BR-26/28, TR-10; implemented by T-94).
 * refundPercent is an integer 0-100 and reason is mandatory. Cancellation frees
 * the slot independently of refund success. The implementation owns transaction
 * boundaries: cancellation commits before any gateway call (BR-18/28).
 * Do not invoke inside an open caller transaction. A resolved call does not
 * promise refund success; failed/unknown refunds follow the payment queue.
 * @param {string} bookingId Booking UUID.
 * @param {{refundPercent: number, reason: string}} input Deposit refund percentage and reason.
 * @param {Actor} actor Trusted GARAGE_ADMIN identity.
 * @param {{paymentDeps?: object}} [options] Trusted payment dependencies for isolated tests.
 * @returns {Promise<void>} Cancellation committed and refund outcome recorded for follow-up.
 */
export async function cancelAsAdmin(bookingId, input, actor, { paymentDeps } = {}) {
  const actions = await import('./admin-actions.js');

  await actions.cancelAsAdmin(bookingId, input, actor, { paymentDeps });
}

/**
 * Record NO_SHOW (US-BK-16, BR-40, TR-07; implemented by T-94).
 * Must enforce GARAGE_ADMIN, CONFIRMED and database now >= start + CFG-15.
 * Keeps the deposit, never charges the balance, owns transaction and audit.
 * @param {string} bookingId Booking UUID.
 * @param {Actor} actor Trusted GARAGE_ADMIN identity.
 * @returns {Promise<void>} Resolves only after the no-show commits.
 */
export async function markNoShow(bookingId, actor) {
  const actions = await import('./admin-actions.js');
  return actions.markNoShow(bookingId, actor);
}

/**
 * Handle technician unavailability or disable/re-role (US-BK-11/18, BR-32/33/34).
 * For an unavailability window supply both instants; for disable/re-role omit
 * window to cover all future bookings using the database clock (BR-45).
 * Only CONFIRMED bookings are processed, soonest first. Try a free replacement
 * at the same time and bay under BR-11 before flagging; never flag checkout holds.
 * Owns BR-12 transaction/BR-44 audit per booking (F/C-3). Service must enforce
 * GARAGE_ADMIN for a window or TECH_ADMIN for disable/re-role; no role inheritance.
 * @param {string} technicianId Affected technician UUID.
 * @param {{startAt: string, endAt: string}|undefined} window Half-open ISO 8601 interval with explicit offsets, or all future bookings.
 * @param {Actor} actor Trusted identity responsible for the triggering change.
 * @param {{ requestId?: string }} [options] the caller's request ID (BR-44), put on every
 *   booking audit event, so they can be followed with the change that caused them (T-44.2)
 * @returns {Promise<BookingSummary[]>} Affected bookings after automatic move or flag, soonest first.
 */
export async function flagForReassignment(technicianId, window, actor, { requestId } = {}) {
  // T-94: loaded on first use, so importing this module stays configuration-free.
  const actions = await import('./admin-actions.js');
  // Only the request ID is passed on: the BR-11 tie-break stays the real one.
  return actions.flagForReassignment(technicianId, window, actor, { requestId });
}

/**
 * BR-43 vehicle archive guard; preserves the agreed #39/T-93 signature.
 * Active means BR-04: CONFIRMED, REASSIGNMENT_REQUIRED, or PENDING_PAYMENT
 * with expires_at > database now (BR-45). Errors must abort vehicle archiving.
 * Caller locks the vehicle before checking and archiving in the same transaction;
 * booking creation takes a compatible vehicle lock and refuses archived vehicles.
 * @param {string} vehicleId Vehicle UUID.
 * @param {TransactionOptions} options Caller's existing vehicle-archive transaction.
 * @returns {Promise<boolean>} True if an active booking references this vehicle.
 */
export async function hasActiveBookingForVehicle(vehicleId, { db }) {
  // Preserve the existing T-93 argument check before querying (BR-43).
  if (typeof vehicleId !== 'string' || vehicleId.trim() === '') {
    throw new TypeError('vehicleId must be a non-empty string');
  }
  return repo.hasActiveForVehicle(vehicleId, db);
}

/**
 * BR-31 capacity-change guard (US-BK-17). Supply exactly one of these shapes:
 * { day } closes a garage-local YYYY-MM-DD day; { bayNumber } retires a bay;
 * { openingTime, closingTime, operatingWeekdays } supplies proposed daily HH:mm
 * hours and ISO weekdays (1 = Monday, 7 = Sunday). The real check must read
 * booking times in garage_config.time_zone, and detect both bookings outside the
 * proposed hours and bookings on a dropped weekday, not merely that bookings
 * exist. Uses BR-04/45, including unexpired holds.
 * Caller checks and applies its change under the same BR-12 locks/transaction;
 * errors abort the change. A false result alone is not a concurrency guarantee.
 * @param {{day: string}|{bayNumber: number}|{openingTime: string, closingTime: string, operatingWeekdays: number[]}} change Proposed capacity reduction.
 * @param {TransactionOptions} options Caller's locked capacity-change transaction.
 * @returns {Promise<boolean>} True if any active booking prevents the change.
 */
export async function hasActiveBookingsAffecting(change, { db }) {
  requireTransaction(db, 'hasActiveBookingsAffecting');
  if (typeof change !== 'object' || change === null || Array.isArray(change)) {
    throw new TypeError('change must be one of { day }, { bayNumber } or the opening hours');
  }
  const keys = Object.keys(change).sort().join(',');
  if (keys === 'day') {
    if (!isIsoDate(change.day)) throw new TypeError('day must be a YYYY-MM-DD date');
    return repo.hasAffectableOnDay(change.day, db);
  }
  if (keys === 'bayNumber') {
    if (!Number.isInteger(change.bayNumber) || change.bayNumber <= 0) {
      throw new TypeError('bayNumber must be a positive integer');
    }
    return repo.hasAffectableOnBay(change.bayNumber, db);
  }
  if (keys === 'closingTime,openingTime,operatingWeekdays') {
    const { openingTime, closingTime, operatingWeekdays } = change;
    if (!isTimeOfDay(openingTime) || !isTimeOfDay(closingTime) || closingTime <= openingTime) {
      throw new TypeError('openingTime and closingTime must be HH:mm, closing after opening');
    }
    if (
      !Array.isArray(operatingWeekdays) ||
      operatingWeekdays.length === 0 ||
      new Set(operatingWeekdays).size !== operatingWeekdays.length ||
      !operatingWeekdays.every((d) => Number.isInteger(d) && d >= 1 && d <= 7)
    ) {
      throw new TypeError('operatingWeekdays must be distinct ISO weekdays, 1 (Monday) to 7');
    }
    return repo.hasAffectableOutsideHours({ openingTime, closingTime, operatingWeekdays }, db);
  }
  throw new TypeError('change must be exactly one of { day }, { bayNumber } or the opening hours');
}

/**
 * T-100, W-07 (US-BK-07): the customer's own bookings still to come or under way now, CONFIRMED
 * or REASSIGNMENT_REQUIRED, soonest first. Never a bay or technician (BR-09).
 * @param {{ id: string, role: string }} actor req.user, CUSTOMER
 * @returns {Promise<{ id: string, status: string, statusLabel: string, day: string,
 *   dateLabel: string, startTime: string, serviceName: string, registration: string }[]>}
 * @throws ForbiddenError (403) for another role
 */
export async function listUpcoming(actor) {
  return (await import('./my-bookings.js')).listUpcoming(actor);
}

/**
 * BR-41 account-deletion guard (US-ACC-03). Active uses BR-04/45; balance owed
 * means a booking with balance_status OUTSTANDING, regardless of booking state.
 * Both booleans must be false before deletion; errors must abort deletion.
 * Caller serialises deletion against booking/payment changes and performs the
 * check and deletion in one transaction. This is an internal service, not a route;
 * accounts must authorise ownership and reauthenticate before calling it.
 * @param {string} customerId Customer user UUID, resolved by accounts from the session.
 * @param {TransactionOptions} options Caller's account-deletion transaction.
 * @returns {Promise<{hasActiveBookings: boolean, hasOutstandingBalance: boolean}>} Independent reasons deletion is blocked.
 */
export async function customerBlockers(customerId, { db }) {
  requireTransaction(db, 'customerBlockers');
  if (typeof customerId !== 'string' || !UUID.test(customerId)) {
    throw new TypeError('customerId must be a UUID');
  }
  return repo.blockersForCustomer(customerId, db);
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function isIsoDate(value) {
  if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
  const date = new Date(`${value}T00:00:00Z`);
  return !Number.isNaN(date.getTime()) && date.toISOString().slice(0, 10) === value;
}

function isTimeOfDay(value) {
  return typeof value === 'string' && /^([01]\d|2[0-3]):[0-5]\d$/.test(value);
}

/**
 * These guards only mean something inside the caller's locked transaction: a
 * "no" read outside it can be out of date before the change is applied (BR-12).
 */
function requireTransaction(db, name) {
  if (!db || typeof db.query !== 'function' || !isInTransaction()) {
    throw new TypeError(`bookings.${name} needs the client from withTransaction()`);
  }
}
