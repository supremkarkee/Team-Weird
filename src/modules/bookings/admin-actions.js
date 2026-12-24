// T-94: the garage admin's booking actions behind the T-22.1 contracts in index.js.
// index.js imports this file only when one of them is called, so importing the
// bookings interface still loads no configuration and opens no database pool.
//
// Every action owns its transactions (one per booking), takes the BR-12 day lock
// before reading the booking, changes status only with a guarded UPDATE, and writes
// its audit event in the same transaction (BR-44).
import * as audit from '../../shared/audit.js';
import { withTransaction } from '../../shared/db.js';
import {
  ConflictError,
  ForbiddenError,
  NotFoundError,
  ValidationError,
} from '../../shared/errors.js';
import { isInTransaction } from '../../shared/transaction-context.js';
import * as garage from '../garage/index.js';
import * as payments from '../payments/index.js';
import * as staff from '../staff/index.js';

import { chooseBay, chooseTechnician } from './allocation.js';
import * as repo from './repository.js';

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
// An ISO 8601 instant with an explicit offset, as the T-22.1 contract asks.
const INSTANT = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(:\d{2}(\.\d+)?)?(Z|[+-]\d{2}:\d{2})$/;

/**
 * US-BK-11 AC2, US-BK-18, BR-32 to BR-34, F/C-3: a technician is unavailable for a
 * window, or (no window) disabled or re-roled. Each CONFIRMED booking of theirs in
 * the window, or still to come, is moved to another free technician in the same bay
 * and time (BR-33, BR-11 with holds counted, EC-33), or flagged REASSIGNMENT_REQUIRED
 * (TR-04). Checkout holds are never touched (BR-32).
 *
 * Call it after the change that caused it has committed (the unavailability window is
 * saved, or the account is disabled), and never inside a transaction: each booking
 * gets its own. If it fails part-way, the bookings already handled stay handled, and
 * calling it again picks up the rest.
 *
 * @param {string} technicianId
 * @param {{ startAt: string, endAt: string } | undefined} window half-open, ISO 8601 with offsets
 * @param {{ id: string, role: string }} actor GARAGE_ADMIN with a window, TECH_ADMIN without
 * @param {{ random?: () => number, requestId?: string }} [options] BR-11 tie-break, for tests
 * @returns {Promise<object[]>} BookingSummary of each booking handled, soonest first
 * @throws {ForbiddenError} wrong role for the call (403)
 * @throws {ValidationError} a malformed window, or start not before end (400)
 * @throws {TypeError} a malformed technician ID, or called inside a transaction
 */
export async function flagForReassignment(technicianId, window, actor, options = {}) {
  if (typeof technicianId !== 'string' || !UUID.test(technicianId)) {
    throw new TypeError('technicianId must be a UUID');
  }
  // The T-22.1 contract: no role inherits the other's call.
  const allowed = window === undefined ? 'TECH_ADMIN' : 'GARAGE_ADMIN';
  if (actor?.role !== allowed || typeof actor.id !== 'string') {
    throw new ForbiddenError('wrong_role');
  }
  if (isInTransaction()) {
    throw new TypeError('bookings.flagForReassignment owns its transactions; call it after commit');
  }
  const span = window === undefined ? null : parseWindow(window);

  const affected = await repo.confirmedForTechnician(technicianId, span);
  const handled = [];
  for (const { id, day } of affected) {
    const summary = await withTransaction((db) =>
      moveOrFlag(db, { bookingId: id, day, technicianId, span, actor, options }),
    );
    if (summary) handled.push(summary);
  }
  return handled;
}

/** F/C-3 transaction: one booking, under the day lock. */
async function moveOrFlag(db, { bookingId, day, technicianId, span, actor, options }) {
  // BR-12: the day first, then read the booking as it now stands.
  await garage.lockDays([day], { db });
  const booking = await repo.bookingForUpdate(bookingId, db);
  const slot = booking && { startAt: new Date(booking.startAt), endAt: new Date(booking.endAt) };
  const stillAffected =
    booking &&
    booking.day === day &&
    booking.status === 'CONFIRMED' &&
    booking.technicianId === technicianId &&
    (span === null || (slot.startAt < span.endAt && slot.endAt > span.startAt));
  // Moved, cancelled or rescheduled since the list was read: nothing to do here.
  if (!stillAffected) return undefined;

  const [technicians, bookings, unavailability, minutesByTechnician] = await Promise.all([
    staff.listActiveTechnicians({ db }),
    repo.activeBookingsBetween(slot.startAt, slot.endAt, db),
    garage.listUnavailability(booking.startAt, booking.endAt, { db }),
    repo.technicianMinutesOnDay(day, db),
  ]);

  // BR-33: same bay and time, so only the technician can change. BR-06: the
  // replacement is active, not unavailable, and has no other active booking then.
  const replacement = chooseTechnician({
    technicianIds: technicians.map((t) => t.id).filter((id) => id !== technicianId),
    bookings: bookings.filter((b) => b.id !== bookingId),
    unavailability: unavailability.map((u) => ({
      technicianId: u.technicianId,
      startAt: new Date(u.startAt),
      endAt: new Date(u.endAt),
    })),
    minutesByTechnician,
    slot,
    random: options.random ?? Math.random,
  });

  const reason = span === null ? 'TECHNICIAN_DISABLED' : 'TECHNICIAN_UNAVAILABLE';
  const event = {
    actorType: 'USER',
    actorUserId: actor.id,
    actorRoleSnapshot: actor.role,
    entityType: 'BOOKING',
    entityId: bookingId,
    fromState: 'CONFIRMED',
    reason,
    requestId: options.requestId,
  };

  if (replacement) {
    const moved = await repo.moveTechnician(bookingId, technicianId, replacement, db);
    await audit.record(
      {
        ...event,
        action: 'BOOKING_TECHNICIAN_MOVED',
        toState: 'CONFIRMED',
        details: { technicianId: { from: technicianId, to: replacement } },
      },
      db,
    );
    return moved;
  }

  const flagged = await repo.flagBooking(bookingId, technicianId, db); // TR-04
  await audit.record({ ...event, action: 'BOOKING_FLAGGED', toState: 'REASSIGNMENT_REQUIRED' }, db);
  return flagged;
}

/** A half-open window of two ISO 8601 instants with offsets, start before end (BR-32). */
function parseWindow(window) {
  const bad = new ValidationError({ window: 'The window needs a start before its end.' });
  if (typeof window !== 'object' || window === null) throw bad;
  const { startAt, endAt } = window;
  if (!INSTANT.test(startAt ?? '') || !INSTANT.test(endAt ?? '')) throw bad;
  const span = { startAt: new Date(startAt), endAt: new Date(endAt) };
  if (Number.isNaN(span.startAt.getTime()) || Number.isNaN(span.endAt.getTime())) throw bad;
  if (span.startAt >= span.endAt) throw bad;
  return span;
}

// ---------------------------------------------------------------------------
// T-94 part 2: markNoShow, cancelAsAdmin, reassign and reschedule. Garage admin only
// (MS-BK-09), each in transactions of its own, the day lock before the booking is read.

/** The garage admin, from req.user; no other role may call these (MS-BK-09). */
function requireGarageAdmin(actor) {
  if (actor?.role !== 'GARAGE_ADMIN' || typeof actor.id !== 'string') {
    throw new ForbiddenError('wrong_role');
  }
}

function requireNoTransaction(name) {
  if (isInTransaction()) {
    throw new TypeError(`bookings.${name} owns its transactions; call it after commit`);
  }
}

/** A booking ID that is not a UUID cannot exist (404). */
function requireBookingId(bookingId) {
  if (typeof bookingId !== 'string' || !UUID.test(bookingId)) throw new NotFoundError();
}

/** The reason every admin change is audited with (BR-44): required, trimmed, 1–500. */
function parseReason(reason) {
  const text = typeof reason === 'string' ? reason.trim() : '';
  if (text.length < 1 || text.length > 500) {
    throw new ValidationError({ reason: 'Enter a reason of up to 500 characters.' });
  }
  return text;
}

const adminEvent = (actor, booking, requestId) => ({
  actorType: 'USER',
  actorUserId: actor.id,
  actorRoleSnapshot: actor.role,
  entityType: 'BOOKING',
  entityId: booking.id,
  fromState: booking.status,
  requestId,
});

/**
 * Lock the booking's day (BR-12), then read the booking under a row lock, inside one
 * transaction, and run `fn` on it. `extraDays` are further days to lock with it,
 * earliest first (a reschedule's new date).
 * @throws {NotFoundError} no such booking (404)
 * @throws {ConflictError} the booking changed day while its day was being locked (409)
 */
async function withLockedBooking(bookingId, { graceMinutes = 0, extraDays = [] }, fn) {
  const day = (await repo.bookingDayAndDuration(bookingId))?.day;
  if (!day) throw new NotFoundError();
  return withTransaction(async (db) => {
    await garage.lockDays([day, ...extraDays], { db });
    const booking = await repo.bookingForAdmin(bookingId, graceMinutes, db);
    if (!booking) throw new NotFoundError();
    if (booking.day !== day) throw new ConflictError('booking_changed');
    return fn(db, booking);
  });
}

/**
 * US-BK-16, BR-40, TR-07, F/C-5: a CONFIRMED booking whose customer never came becomes
 * NO_SHOW, once start + the no-show grace (CFG-15) has passed by the database clock.
 * The deposit is kept and no balance is ever charged; balance_status stays DEPOSIT_PAID.
 * @param {string} bookingId
 * @param {{ id: string, role: string }} actor req.user, GARAGE_ADMIN
 * @param {{ requestId?: string }} [options]
 * @throws {ForbiddenError} not a garage admin (403)
 * @throws {NotFoundError} no such booking (404)
 * @throws {ConflictError} 'not_confirmed', or 'too_early' before start + grace (409)
 */
export async function markNoShow(bookingId, actor, options = {}) {
  requireGarageAdmin(actor);
  requireNoTransaction('markNoShow');
  requireBookingId(bookingId);
  const { noShowGraceMinutes } = await garage.getSettings();

  await withLockedBooking(bookingId, { graceMinutes: noShowGraceMinutes }, async (db, booking) => {
    if (booking.status !== 'CONFIRMED') throw new ConflictError('not_confirmed');
    if (!booking.noShowDue) throw new ConflictError('too_early');
    if (!(await repo.markNoShow(bookingId, db))) throw new ConflictError('not_confirmed');
    await audit.record(
      {
        ...adminEvent(actor, booking, options.requestId),
        action: 'BOOKING_NO_SHOW',
        toState: 'NO_SHOW',
      },
      db,
    );
  });
}

/**
 * US-BK-13, BR-26, BR-28, TR-10, F/C-2.2: the garage cancels a CONFIRMED or
 * REASSIGNMENT_REQUIRED booking at any time, with a reason and a refund of 0–100% of
 * the deposit.
 *
 * The first transaction sets CANCELLED_ADMIN (which frees the bay and technician) and,
 * above 0%, adds the PENDING deposit refund. Only after it commits is the gateway asked
 * (BR-18). The booking stays cancelled whatever the refund does (BR-28): a refusal is
 * FAILED for the admin queue, an unknown outcome stays PENDING for F/C-8. At 0% the
 * deposit is kept; the stored 0% and the audit event are its record.
 *
 * @param {string} bookingId
 * @param {{ refundPercent: number, reason: string }} input
 * @param {{ id: string, role: string }} actor req.user, GARAGE_ADMIN
 * @param {{ requestId?: string, paymentDeps?: object }} [options] `paymentDeps` is a fake
 *   gateway, for tests
 * @returns {Promise<{ refund: 'NONE' | 'SUCCEEDED' | 'FAILED' | 'UNKNOWN' }>}
 * @throws {ForbiddenError} not a garage admin (403)
 * @throws {ValidationError} no reason, or a refund that is not a whole 0 to 100 (400)
 * @throws {NotFoundError} no such booking (404)
 * @throws {ConflictError} 'not_cancellable': not CONFIRMED or REASSIGNMENT_REQUIRED (409)
 */
export async function cancelAsAdmin(bookingId, input, actor, options = {}) {
  requireGarageAdmin(actor);
  requireNoTransaction('cancelAsAdmin');
  requireBookingId(bookingId);
  const reason = parseReason(input?.reason);
  const refundPercent = input?.refundPercent;
  if (!Number.isInteger(refundPercent) || refundPercent < 0 || refundPercent > 100) {
    throw new ValidationError({ refundPercent: 'Enter a whole percentage from 0 to 100.' });
  }

  const refund = await withLockedBooking(bookingId, {}, async (db, booking) => {
    if (!['CONFIRMED', 'REASSIGNMENT_REQUIRED'].includes(booking.status)) {
      throw new ConflictError('not_cancellable');
    }
    const cancelled = await repo.cancelByAdmin(
      bookingId,
      booking.status,
      { actorId: actor.id, reason, refundPercent },
      db,
    );
    if (!cancelled) throw new ConflictError('not_cancellable');
    await audit.record(
      {
        ...adminEvent(actor, booking, options.requestId),
        action: 'BOOKING_CANCELLED_BY_ADMIN',
        toState: 'CANCELLED_ADMIN',
        reason,
        details: { refundPercent },
      },
      db,
    );
    if (refundPercent === 0) return null;
    return payments.startDepositRefund(
      { bookingId, percent: refundPercent, reason, actor, requestId: options.requestId },
      { db },
    );
  });

  // F/C-2.2 after TXN1: the cancellation has committed, so the slot is already free.
  if (!refund) return { refund: 'NONE' };
  const sent = await payments.sendDepositRefund(
    { transactionId: refund.transactionId, actor, requestId: options.requestId },
    { deps: options.paymentDeps },
  );
  return { refund: sent.outcome };
}

/**
 * BR-06, BR-35: is this technician free for [startAt, endAt)? Active with role
 * TECHNICIAN, no unavailability window overlapping, and no other active booking then
 * (holds count, BR-04). The booking being moved is left out of its own way.
 */
async function technicianFree(db, { technicianId, startAt, endAt, excludeBookingId }) {
  // T-58.3: sequence reads on the shared PostgreSQL transaction client.
  const technicians = await staff.listActiveTechnicians({ db });
  const active = await repo.activeBookingsBetween(startAt, endAt, db);
  const unavailability = await garage.listUnavailability(startAt, endAt, { db });
  return (
    technicians.some((t) => t.id === technicianId) &&
    !unavailability.some((u) => u.technicianId === technicianId) &&
    !active.some((b) => b.id !== excludeBookingId && b.technicianId === technicianId)
  );
}

/** A booking a garage admin may still move: CONFIRMED or flagged, and not yet started. */
function requireMovable(booking) {
  if (!['CONFIRMED', 'REASSIGNMENT_REQUIRED'].includes(booking.status)) {
    throw new ConflictError('not_movable');
  }
  // BR-36: resolved before the start time, or not here (the sweep sets UNRESOLVED).
  if (booking.started) throw new ConflictError('started');
}

function parseTechnicianId(technicianId) {
  if (typeof technicianId !== 'string' || !UUID.test(technicianId)) {
    throw new ValidationError({ technicianId: 'Choose a technician.' });
  }
  return technicianId;
}

/**
 * US-BK-12 AC1, BR-35, BR-47, TR-05, F/C-3.1 (same date and time): give a CONFIRMED or
 * REASSIGNMENT_REQUIRED booking the technician the garage admin chose, in the same bay
 * and time. The technician must be free (BR-06); the one it had is allowed again if they
 * are free now (EC-24). A flagged booking becomes CONFIRMED (TR-05); a CONFIRMED one
 * stays CONFIRMED (BR-47). The customer is told outside the system.
 * @param {string} bookingId
 * @param {{ technicianId: string, reason: string }} input
 * @param {{ id: string, role: string }} actor req.user, GARAGE_ADMIN
 * @param {{ requestId?: string }} [options]
 * @throws {ForbiddenError} not a garage admin (403)
 * @throws {ValidationError} no reason, or no technician chosen (400)
 * @throws {NotFoundError} no such booking (404)
 * @throws {ConflictError} 'not_movable', 'started' or 'technician_not_free' (409)
 */
export async function reassign(bookingId, input, actor, options = {}) {
  requireGarageAdmin(actor);
  requireNoTransaction('reassign');
  requireBookingId(bookingId);
  const reason = parseReason(input?.reason);
  const technicianId = parseTechnicianId(input?.technicianId);

  await withLockedBooking(bookingId, {}, async (db, booking) => {
    requireMovable(booking);
    const free = await technicianFree(db, {
      technicianId,
      startAt: booking.startAt,
      endAt: booking.endAt,
      excludeBookingId: booking.id,
    });
    if (!free) throw new ConflictError('technician_not_free');

    const moved = await repo.moveBooking(
      booking.id,
      booking.status,
      { technicianId, bayNumber: booking.bayNumber, day: booking.day, startAt: booking.startAt },
      db,
    );
    if (!moved) throw new ConflictError('not_movable');
    await audit.record(
      {
        ...adminEvent(actor, booking, options.requestId),
        action: 'BOOKING_REASSIGNED',
        toState: 'CONFIRMED',
        reason,
        details: { technicianId: { from: booking.technicianId, to: technicianId } },
      },
      db,
    );
  });
}

/**
 * US-BK-12 AC1, BR-35, BR-47, TR-05, F/C-3.1 (new date or time), EC-19: move a CONFIRMED
 * or REASSIGNMENT_REQUIRED booking to a new start with the technician the garage admin
 * chose. The new start passes the full checkout checks: BR-01 (operating day, not
 * closed, inside the horizon, so not today) and BR-02; the vehicle has no other booking
 * then (BR-07). The duration is the booking's own snapshot.
 *
 * One transaction: the old and new dates locked earliest first (BR-12), then the bay.
 * The current bay is kept if it is free, otherwise the lowest free bay (BR-10). The
 * technician must be free (BR-06). The booking ends CONFIRMED (TR-05 if it was flagged).
 *
 * @param {string} bookingId
 * @param {{ startAt: string, technicianId: string, reason: string }} input startAt is an
 *   ISO 8601 instant with an offset
 * @param {{ id: string, role: string }} actor req.user, GARAGE_ADMIN
 * @param {{ requestId?: string }} [options]
 * @throws {ForbiddenError} not a garage admin (403)
 * @throws {ValidationError} no reason or technician, a start that is not bookable, or
 *   the vehicle is booked then (400)
 * @throws {NotFoundError} no such booking (404)
 * @throws {ConflictError} 'not_movable', 'started', 'slot_taken' (no free bay) or
 *   'technician_not_free' (409)
 */
export async function reschedule(bookingId, input, actor, options = {}) {
  requireGarageAdmin(actor);
  requireNoTransaction('reschedule');
  requireBookingId(bookingId);
  const reason = parseReason(input?.reason);
  const technicianId = parseTechnicianId(input?.technicianId);
  const notBookable = new ValidationError({
    startAt: 'That time is not available. Choose another.',
  });
  if (typeof input.startAt !== 'string' || !INSTANT.test(input.startAt)) throw notBookable;
  const requested = new Date(input.startAt);
  if (Number.isNaN(requested.getTime())) throw notBookable;

  const settings = await garage.getSettings();
  const current = await repo.bookingDayAndDuration(bookingId);
  if (!current) throw new NotFoundError();

  // BR-35, BR-01, BR-02: the same checks a customer's checkout makes, for this duration.
  const local = await repo.localDayAndTime(requested.toISOString(), settings.timeZone);
  const { chosenSlot } = await import('./service.js');
  let slot;
  try {
    slot = await chosenSlot(settings, current, local.day, local.time);
  } catch (error) {
    if (error instanceof ValidationError) throw notBookable;
    throw error;
  }
  if (slot.startAt.getTime() !== requested.getTime()) throw notBookable;

  await withLockedBooking(bookingId, { extraDays: [slot.day] }, async (db, booking) => {
    requireMovable(booking);
    if (booking.durationMinutes !== current.durationMinutes)
      throw new ConflictError('booking_changed');

    // Closing a day takes its lock, so this is the closure state the move commits under.
    if ((await garage.listClosedDays(slot.day, slot.day, { db })).length > 0) throw notBookable;

    // BR-07: the vehicle has no other active booking overlapping the new slot.
    if (
      booking.vehicleId &&
      (await repo.vehicleHasOverlap(booking.vehicleId, slot.startAt, slot.endAt, db, {
        excludeBookingId: booking.id,
      }))
    ) {
      throw new ValidationError({ startAt: 'The vehicle already has a booking at that time.' });
    }

    // BR-10: keep the current bay if it is free, otherwise the lowest free bay.
    const [bays, active] = await Promise.all([
      garage.listActiveBays({ db }),
      repo.activeBookingsBetween(slot.startAt, slot.endAt, db),
    ]);
    const others = active.filter((b) => b.id !== booking.id);
    const bayNumbers = bays.map((b) => b.bayNumber);
    const free = chooseBay(bayNumbers, others, slot);
    const keep =
      bayNumbers.includes(booking.bayNumber) &&
      chooseBay([booking.bayNumber], others, slot) === booking.bayNumber;
    const bayNumber = keep ? booking.bayNumber : free;
    if (bayNumber === undefined) throw new ConflictError('slot_taken');

    // BR-12: then the bay. A bay retired before we got its lock is no longer free.
    await garage.lockBays([bayNumber], { db });
    const stillActive = await garage.listActiveBays({ db });
    if (!stillActive.some((b) => b.bayNumber === bayNumber)) throw new ConflictError('slot_taken');

    const technicianOk = await technicianFree(db, {
      technicianId,
      startAt: slot.startAt.toISOString(),
      endAt: slot.endAt.toISOString(),
      excludeBookingId: booking.id,
    });
    if (!technicianOk) throw new ConflictError('technician_not_free');

    const moved = await repo.moveBooking(
      booking.id,
      booking.status,
      { technicianId, bayNumber, day: slot.day, startAt: slot.startAt },
      db,
    );
    if (!moved) throw new ConflictError('not_movable');
    await audit.record(
      {
        ...adminEvent(actor, booking, options.requestId),
        action: 'BOOKING_RESCHEDULED',
        toState: 'CONFIRMED',
        reason,
        details: {
          startAt: { from: booking.startAt, to: slot.startAt.toISOString() },
          technicianId: { from: booking.technicianId, to: technicianId },
          bayNumber: { from: booking.bayNumber, to: bayNumber },
        },
      },
      db,
    );
  });
}
