// T-94: the garage admin's booking actions behind the T-22.1 contracts in index.js.
// index.js imports this file only when one of them is called, so importing the
// bookings interface still loads no configuration and opens no database pool.
//
// Every action owns its transactions (one per booking), takes the BR-12 day lock
// before reading the booking, changes status only with a guarded UPDATE, and writes
// its audit event in the same transaction (BR-44).
import * as audit from '../../shared/audit.js';
import { withTransaction } from '../../shared/db.js';
import { ForbiddenError, ValidationError } from '../../shared/errors.js';
import { isInTransaction } from '../../shared/transaction-context.js';
import * as garage from '../garage/index.js';
import * as staff from '../staff/index.js';

import { chooseTechnician } from './allocation.js';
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
