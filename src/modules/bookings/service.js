// T-25, US-BK-01: availability for the booking steps (W-11, W-12).
// T-39, US-BK-02: the checkout hold (W-13).
import { config } from '../../config/index.js';
import * as audit from '../../shared/audit.js';
import { withTransaction } from '../../shared/db.js';
import {
  ConflictError,
  ForbiddenError,
  NotFoundError,
  ValidationError,
} from '../../shared/errors.js';
import { splitDeposit } from '../../shared/money.js';
import * as garage from '../garage/index.js';
import * as staff from '../staff/index.js';
import * as vehicles from '../vehicles/index.js';

import { allocateHold } from './allocation.js';
import { availableSlots, startTimes } from './availability.js';
import * as repo from './repository.js';

/**
 * Which dates and start times a service can be booked at (US-BK-01).
 *
 * Reads the garage's settings, closed days, bays and technician unavailability,
 * the active technicians and the active bookings in the window, then runs the
 * availability check. Display only: allocation (T-40) re-checks under locks.
 *
 * @param {string} serviceId an active service's ID
 * @param {{ db?: { query: Function } }} [options]
 * @returns {Promise<{ fromDay: string, toDay: string, days: { day: string, times: string[] }[] }>}
 *   The window (CFG-07) and, for each operating, open day in it, its free start
 *   times. A date in the window that is not listed is a weekend or closed day.
 *   Only dates and start times (BR-09).
 * @throws {NotFoundError} if the service does not exist or is switched off
 */
export async function getAvailability(serviceId, { db } = {}) {
  const services = await garage.listActiveServices({ db });
  const service = services.find((s) => s.id === serviceId);
  if (!service) throw new NotFoundError('Service not found');

  const settings = await garage.getSettings({ db });
  const { fromDay, toDay } = await repo.bookingWindow(settings, db);
  const closedDays = (await garage.listClosedDays(fromDay, toDay, { db })).map((c) => c.day);

  const candidates = await repo.candidateSlots(
    {
      timeZone: settings.timeZone,
      fromDay,
      toDay,
      operatingWeekdays: settings.operatingWeekdays,
      closedDays,
      startTimes: startTimes({ ...settings, durationMinutes: service.durationMinutes }),
      durationMinutes: service.durationMinutes,
    },
    db,
  );
  if (candidates.length === 0) return { fromDay, toDay, days: [] };

  // The two bulk reads cover every candidate at once.
  const windowStart = candidates[0].startAt;
  const windowEnd = candidates.reduce((last, c) => (c.endAt > last ? c.endAt : last), windowStart);

  const [bays, technicians, bookings, unavailability] = await Promise.all([
    garage.listActiveBays({ db }),
    staff.listActiveTechnicians({ db }),
    repo.activeBookingsBetween(windowStart, windowEnd, db),
    garage.listUnavailability(windowStart.toISOString(), windowEnd.toISOString(), { db }),
  ]);

  const days = availableSlots({
    candidates,
    bayNumbers: bays.map((b) => b.bayNumber),
    technicianIds: technicians.map((t) => t.id),
    bookings,
    unavailability: unavailability.map((u) => ({
      technicianId: u.technicianId,
      startAt: new Date(u.startAt),
      endAt: new Date(u.endAt),
    })),
  });
  return { fromDay, toDay, days };
}

/**
 * US-BK-02 AC4, BR-07, BR-08: checkout was refused for one of the account's own
 * reasons. `reason` is 'open_hold', 'booking_cap' or 'vehicle_clash'.
 */
export class CheckoutRefusedError extends ConflictError {
  /** @param {'open_hold' | 'booking_cap' | 'vehicle_clash'} reason */
  constructor(reason) {
    super(`checkout_refused:${reason}`);
    this.name = 'CheckoutRefusedError';
    this.reason = reason;
  }
}

/**
 * BR-01, BR-02 (F/C-1 V1): the exact slot for a chosen date and start time, or a
 * ValidationError if the date is outside the window, not an operating day, closed,
 * or the time is not one of the service's start times.
 */
async function chosenSlot(settings, service, day, time) {
  const { fromDay, toDay } = await repo.bookingWindow(settings);
  const notAvailable = new ValidationError({ time: 'That time is not available. Choose another.' });
  if (day < fromDay || day > toDay) throw notAvailable;
  const closedDays = (await garage.listClosedDays(day, day)).map((c) => c.day);
  const candidates = await repo.candidateSlots({
    timeZone: settings.timeZone,
    fromDay: day,
    toDay: day,
    operatingWeekdays: settings.operatingWeekdays,
    closedDays,
    startTimes: startTimes({ ...settings, durationMinutes: service.durationMinutes }),
    durationMinutes: service.durationMinutes,
  });
  const slot = candidates.find((c) => c.time === time);
  if (!slot) throw notAvailable;
  return slot;
}

/**
 * US-BK-02, TR-01 (F/C-1 transaction 1): start checkout by holding the chosen slot.
 *
 * The account lock comes first, then the BR-07 and BR-08 checks, then T-40's
 * allocation (BR-12 day and bay locks, re-check, insert), all in one transaction.
 *
 * @param {{ id: string, role: string }} actor req.user
 * @param {{ vehicleId: string, serviceId: string, day: string, time: string }} input
 * @param {{ requestId?: string, random?: () => number }} [options] `random` is BR-11's
 *   tie-break, for tests; routes leave it out (Math.random)
 * @returns {Promise<{ id: string }>} the hold
 * @throws {ValidationError} the service is not active or the slot is not bookable (400)
 * @throws {ForbiddenError} not a customer, or not their own active vehicle (403)
 * @throws {CheckoutRefusedError} BR-07 or BR-08 (409)
 * @throws {import('./allocation.js').SlotTakenError} the slot went first (409)
 */
export async function startCheckout(actor, input, { requestId, random } = {}) {
  // Garage admin bookings (US-BK-19) arrive with T-70.
  if (actor?.role !== 'CUSTOMER') throw new ForbiddenError('wrong_role');

  // BR-13: service, price and duration from the server, never the request.
  const services = await garage.listActiveServices();
  const service = services.find((s) => s.id === input.serviceId);
  if (!service) throw new ValidationError({ serviceId: 'Choose a service' });

  // SEC1: only my own, non-archived vehicle (US-VEH-02 AC3).
  const vehicle = (await vehicles.listMyVehicles(actor.id)).find((v) => v.id === input.vehicleId);
  if (!vehicle) throw new ForbiddenError('not_owner');

  const settings = await garage.getSettings();
  const slot = await chosenSlot(settings, service, input.day, input.time);
  const money = splitDeposit(service.pricePence, settings.depositPercent); // BR-19

  return withTransaction(async (db) => {
    await repo.lockCheckoutAccount(actor.id, db);

    // BR-08: one open hold (CFG-14) and two active bookings (CFG-13), this one included.
    const counts = await repo.checkoutCounts(actor.id, db);
    if (counts.holds >= settings.maxCheckoutHolds) throw new CheckoutRefusedError('open_hold');
    if (counts.active >= settings.maxActiveBookings) throw new CheckoutRefusedError('booking_cap');

    // BR-07: the vehicle has no overlapping active booking.
    if (await repo.vehicleHasOverlap(vehicle.id, slot.startAt, slot.endAt, db)) {
      throw new CheckoutRefusedError('vehicle_clash');
    }

    const hold = await allocateHold(
      db,
      {
        createdBy: actor.id,
        customerId: actor.id,
        vehicleId: vehicle.id,
        registration: vehicle.registrationNumber,
        service,
        money,
        slot,
        holdSeconds: config.checkout.holdServerSeconds,
      },
      { random },
    );

    // BR-44
    await audit.record(
      {
        actorType: 'USER',
        actorUserId: actor.id,
        actorRoleSnapshot: actor.role,
        action: 'BOOKING_HELD',
        entityType: 'BOOKING',
        entityId: hold.id,
        fromState: null,
        toState: 'PENDING_PAYMENT',
        requestId,
      },
      db,
    );
    return { id: hold.id };
  });
}

/**
 * W-13: the customer's own hold for the checkout page.
 *
 * `active` is false once the browser timer (CFG-10) has run out, even though the server
 * keeps the slot a little longer (CFG-09) for a payment already on its way.
 * `timerSeconds` is what the countdown shows, so a reload carries on rather than restarting.
 *
 * @param {{ id: string }} actor req.user
 * @param {string} bookingId
 * @throws {ForbiddenError} for anything not the customer's own booking (403)
 */
export async function getHold(actor, bookingId) {
  const settings = await garage.getSettings();
  const hold = await repo.findCustomerHold(bookingId, actor.id, settings.timeZone);
  if (!hold) throw new ForbiddenError('not_owner');
  // Only checkouts have this page. A paid booking's page comes with T-41 and T-55.
  if (hold.status !== 'PENDING_PAYMENT' && hold.status !== 'EXPIRED') {
    throw new NotFoundError('not_a_checkout');
  }

  const grace = config.checkout.holdServerSeconds - config.checkout.holdTimerSeconds;
  const timerSeconds = hold.secondsLeft === null ? 0 : Math.max(0, hold.secondsLeft - grace);
  return { ...hold, timerSeconds, active: timerSeconds > 0 };
}

/**
 * US-BK-02 AC3, BR-21, TR-03: the customer leaves checkout and the slot is released at once.
 *
 * @param {{ id: string, role: string }} actor req.user
 * @param {string} bookingId
 * @param {{ requestId?: string }} [options]
 * @returns {Promise<{ vehicleId: string, serviceId: string, day: string }>} to go back to W-12
 * @throws {ForbiddenError} not the customer's booking (403)
 * @throws {ConflictError} no longer a hold, e.g. a second Cancel (409)
 */
export async function abandonHold(actor, bookingId, { requestId } = {}) {
  const settings = await garage.getSettings();
  const hold = await repo.findCustomerHold(bookingId, actor.id, settings.timeZone);
  if (!hold) throw new ForbiddenError('not_owner');

  await withTransaction(async (db) => {
    const changed = await repo.expireCustomerHold(bookingId, actor.id, db);
    if (!changed) throw new ConflictError('not_a_hold');
    await audit.record(
      {
        actorType: 'USER',
        actorUserId: actor.id,
        actorRoleSnapshot: actor.role,
        action: 'BOOKING_EXPIRED',
        entityType: 'BOOKING',
        entityId: bookingId,
        fromState: 'PENDING_PAYMENT',
        toState: 'EXPIRED',
        reason: 'ABANDONED',
        requestId,
      },
      db,
    );
  });
  return { vehicleId: hold.vehicleId, serviceId: hold.serviceId, day: hold.day };
}
