// T-25, US-BK-01: availability for the booking steps (W-11, W-12).
// T-39, US-BK-02: the checkout hold (W-13). T-41, US-BK-03: paying the deposit (W-13, W-14).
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
import * as accounts from '../accounts/index.js';
import * as garage from '../garage/index.js';
import * as payments from '../payments/index.js';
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
/**
 * BR-01, BR-02: the bookable slot at `day` and `time` for a service of this duration:
 * an operating day, not closed, inside the horizon (CFG-07), at a valid start time.
 * Shared with T-94's reschedule.
 * @param {{ durationMinutes: number }} service
 * @throws {ValidationError} not a bookable slot (400)
 */
export async function chosenSlot(settings, service, day, time) {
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
 * W-13 and W-14: the customer's own booking for the checkout pages, and which page to show.
 *
 * `view` is one of:
 * - `checkout`: the hold is open; the timer runs (CFG-10) and Pay and Cancel are offered.
 *   It ends when the browser timer runs out, although the server keeps the slot a little
 *   longer (CFG-09) for a payment already on its way.
 * - `confirming`: a payment is on its way (deposit PENDING); nothing to press (F/C-8).
 * - `late`: paid, but the hold or the technician was gone; T-42 settles it (F/C-6.2).
 * - `failed`: the payment failed and the slot was released (US-BK-03 AC2).
 * - `expired`: the hold ended without a payment.
 * - `confirmed`: W-14, with the deposit invoice and the free-cancellation deadline.
 *
 * @param {{ id: string }} actor req.user
 * @param {string} bookingId
 * @throws {ForbiddenError} for anything not the customer's own booking (403)
 * @throws {NotFoundError} for a booking past the checkout pages (404)
 */
export async function getHold(actor, bookingId) {
  const settings = await garage.getSettings();
  const hold = await repo.findCustomerHold(bookingId, actor.id, settings.timeZone);
  if (!hold) throw new ForbiddenError('not_owner');
  if (!['PENDING_PAYMENT', 'EXPIRED', 'CONFIRMED'].includes(hold.status)) {
    throw new NotFoundError('not_a_checkout');
  }

  const grace = config.checkout.holdServerSeconds - config.checkout.holdTimerSeconds;
  const timerSeconds = hold.secondsLeft === null ? 0 : Math.max(0, hold.secondsLeft - grace);
  const deposit = await payments.depositState(bookingId);
  const view = viewFor(hold.status, deposit.status, timerSeconds);
  const result = { ...hold, timerSeconds, active: view === 'checkout', view, deposit };

  if (view === 'checkout') {
    result.billingAddress = (await accounts.getBillingDetails(actor.id))?.billingAddress ?? '';
  }
  if (view === 'confirmed') {
    // CFG-12, BR-23: free cancellation runs from confirmed_at.
    result.cancelUntil = new Date(hold.confirmedAt.getTime() + settings.selfCancelMinutes * 60_000);
  }
  return result;
}

function viewFor(status, depositStatus, timerSeconds) {
  if (status === 'CONFIRMED') return 'confirmed';
  if (status === 'EXPIRED') return depositStatus === 'FAILED' ? 'failed' : 'expired';
  if (depositStatus === 'PENDING') return 'confirming';
  if (depositStatus === 'SUCCEEDED') return 'late';
  return timerSeconds > 0 ? 'checkout' : 'expired';
}

/** US-BK-03 AC2, BR-15: the hold lapsed before Pay; nothing was charged. */
export class HoldLapsedError extends ConflictError {
  constructor() {
    super('hold_lapsed');
    this.name = 'HoldLapsedError';
  }
}

/**
 * US-BK-03, F/C-1 steps 1 and 2: Pay deposit on W-13.
 *
 * In one transaction: check the hold is still valid (BR-15), save the billing address
 * (BR-48), and record a PENDING deposit for the server's amount (BR-13, BR-19). Then,
 * outside any transaction (BR-18), get the gateway's card page. Pressing Pay again gives
 * the same deposit row and the same card page (BR-17, US-BK-03 AC5).
 *
 * @param {{ id: string, role: string }} actor req.user
 * @param {string} bookingId
 * @param {{ billingAddress: string }} input validated
 * @param {{ requestId?: string, paymentDeps?: object }} [options] paymentDeps: tests only
 * @returns {Promise<{ url: string }>} the gateway's card page
 * @throws {ForbiddenError} not the customer's booking (403)
 * @throws {HoldLapsedError} the hold has lapsed, or the booking is no longer a hold (409)
 * @throws {ConflictError} the deposit has already succeeded or failed (409)
 * @throws {import('../payments/gateway-client.js').GatewayError} the gateway is unreachable
 */
export async function payDeposit(actor, bookingId, { billingAddress }, options = {}) {
  if (actor?.role !== 'CUSTOMER') throw new ForbiddenError('wrong_role');
  const { requestId, paymentDeps } = options;

  const amountPence = await withTransaction(async (db) => {
    const booking = await repo.bookingForPayment(bookingId, actor.id, db);
    if (!booking) throw new ForbiddenError('not_owner');
    if (!booking.holdValid) throw new HoldLapsedError(); // BR-15
    await accounts.saveBillingAddress(actor.id, billingAddress, { db }); // BR-48
    const deposit = await payments.startDeposit(
      { bookingId, amountPence: booking.depositPence, actor, requestId },
      { db },
    );
    if (deposit.status !== 'PENDING') throw new ConflictError('deposit_already_settled');
    return booking.depositPence;
  });

  const returnUrl = new URL(`book/hold/${bookingId}/return`, config.appBaseUrl).href;
  return payments.openDepositCheckout({ bookingId, amountPence, returnUrl }, { deps: paymentDeps });
}

/**
 * US-BK-03 AC1 to AC3, F/C-1 step 3: the browser is back from the gateway's card page.
 *
 * A GET that changes state, as a recorded exception (EC-37): the return's signature is
 * checked and the gateway is always asked, server to server, before anything changes, and
 * running it twice gives the same result.
 *
 * - Paid, hold still valid and technician still free (BR-16, BR-32): in one transaction,
 *   record the charge, confirm the booking (TR-02) and issue the deposit invoice.
 * - Paid, but the hold or the technician is gone: record the charge and leave the booking
 *   for T-42 (F/C-6.2).
 * - Declined, cancelled or expired on the card page (EC-38): the deposit FAILED and the
 *   booking EXPIRED (TR-03).
 * - The gateway cannot be reached: nothing changes; F/C-8 looks it up later.
 *
 * @param {{ id: string, role: string }} actor req.user
 * @param {string} bookingId
 * @param {{ session: string, status: string, ts: string, sig: string }} query validated
 * @param {{ requestId?: string, paymentDeps?: object }} [options]
 * @throws {ForbiddenError} not the customer's booking, or a forged or mismatched return (403)
 */
export async function completeDeposit(actor, bookingId, query, options = {}) {
  if (actor?.role !== 'CUSTOMER') throw new ForbiddenError('wrong_role');
  const { requestId, paymentDeps } = options;
  // Ownership first, without changing anything.
  const settings = await garage.getSettings();
  const seen = await repo.findCustomerHold(bookingId, actor.id, settings.timeZone);
  if (!seen) throw new ForbiddenError('not_owner');

  const result = await payments.readDepositReturn(
    {
      bookingId,
      sessionId: query.session,
      status: query.status,
      timestamp: query.ts,
      signature: query.sig,
      actor,
      requestId,
    },
    { deps: paymentDeps },
  );
  if (result.outcome === 'INVALID') throw new ForbiddenError('bad_payment_return');
  if (result.outcome === 'UNKNOWN' || result.outcome === 'PENDING') return;

  if (result.outcome === 'FAILED') {
    await withTransaction(async (db) => {
      await result.fail(db);
      // TR-03: the slot is released. Guarded: a booking already moved on stays as it is.
      if (await repo.expireCustomerHold(bookingId, actor.id, db)) {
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
            reason: result.reason,
            requestId,
          },
          db,
        );
      }
    });
    return;
  }

  // SUCCEEDED. Lock the booking's day first (BR-12), then read the booking again under it.
  const { day } = seen;
  await withTransaction(async (db) => {
    await garage.lockDays([day], { db });
    const booking = await repo.bookingForPayment(bookingId, actor.id, db);
    if (booking.status === 'CONFIRMED') {
      await result.settle(db); // a repeated return: already confirmed
      return;
    }
    const confirmable =
      booking.holdValid && booking.day === day && (await technicianStillFree(booking, db));
    if (!confirmable) {
      await result.settle(db); // F/C-6.2: paid, but the slot is T-42's to settle
      return;
    }
    const billing = await accounts.getBillingDetails(actor.id, { db });
    await result.settle(db, {
      invoice: {
        customerName: billing.fullName,
        billingAddress: billing.billingAddress,
        registration: booking.registration,
        serviceName: booking.serviceName,
      },
    });
    await repo.confirmHold(bookingId, db); // TR-02
    await audit.record(
      {
        actorType: 'USER',
        actorUserId: actor.id,
        actorRoleSnapshot: actor.role,
        action: 'BOOKING_CONFIRMED',
        entityType: 'BOOKING',
        entityId: bookingId,
        fromState: 'PENDING_PAYMENT',
        toState: 'CONFIRMED',
        requestId,
      },
      db,
    );
  });
}

/** BR-32 (F/C-1 V6): the hold's technician is still active, available and not double-booked. */
async function technicianStillFree(booking, db) {
  const startAt = new Date(booking.startAt);
  const endAt = new Date(booking.endAt);
  const [technicians, bookings, unavailability] = await Promise.all([
    staff.listActiveTechnicians({ db }),
    repo.activeBookingsBetween(startAt, endAt, db),
    garage.listUnavailability(startAt.toISOString(), endAt.toISOString(), { db }),
  ]);
  return (
    technicians.some((t) => t.id === booking.technicianId) &&
    !unavailability.some((u) => u.technicianId === booking.technicianId) &&
    !bookings.some(
      (b) =>
        b.id !== booking.id &&
        (b.technicianId === booking.technicianId || b.bayNumber === booking.bayNumber),
    )
  );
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
  // T-41: not while a payment is on its way or has been taken (F/C-6.1, F/C-6.2).
  const { status: depositStatus } = await payments.depositState(bookingId);
  if (depositStatus === 'PENDING' || depositStatus === 'SUCCEEDED') {
    throw new ConflictError('payment_in_flight');
  }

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
