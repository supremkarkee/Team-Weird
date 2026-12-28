// T-25, US-BK-01: availability for the booking steps (W-11, W-12).
// T-39, US-BK-02: the checkout hold (W-13). T-41, US-BK-03: paying the deposit (W-13, W-14).
// T-42.2, BR-16: a deposit that succeeds after the hold lapsed (F/C-6.2).
import { validate } from '../../shared/validate.js';
import { adminNoteSchema } from './validation.js';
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

import { allocateHold, chooseBay, chooseTechnician } from './allocation.js';
import { availableSlots, overlaps, startTimes } from './availability.js';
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
 * The account lock comes first, then the vehicle (T-43.2, BR-43), then the BR-07 and
 * BR-08 checks, then T-40's allocation (BR-12 day and bay locks, re-check, insert), all
 * in one transaction.
 *
 * @param {{ id: string, role: string }} actor req.user
 * @param {{ vehicleId?: string, adminNote?: string, serviceId: string, day: string, time: string }} input
 * @param {{ requestId?: string, random?: () => number }} [options] `random` is BR-11's
 *   tie-break, for tests; routes leave it out (Math.random)
 * @returns {Promise<{ id: string }>} the hold
 * @throws {ValidationError} the service is not active or the slot is not bookable (400)
 * @throws {ForbiddenError} wrong role or a customer choosing an unavailable vehicle, including
 *   one archived while this checkout waited for its lock (403)
 * @throws {CheckoutRefusedError} BR-07 or BR-08 (409)
 * @throws {import('./allocation.js').SlotTakenError} the slot went first (409)
 */
export async function startCheckout(actor, input, { requestId, random } = {}) {
  // BR-46 replaces vehicle ownership with the garage administrator’s required note.
  const admin = isStaffCheckout(actor);

  // BR-13: service, price and duration from the server, never the request.
  const services = await garage.listActiveServices();
  const service = services.find((s) => s.id === input.serviceId);
  if (!service) throw new ValidationError({ serviceId: 'Choose a service' });

  // SEC1: only my own, non-archived vehicle (US-VEH-02 AC3).
  const adminNote = admin ? validate(adminNoteSchema, input.adminNote) : null;
  const vehicle = admin
    ? null
    : (await vehicles.listMyVehicles(actor.id)).find((v) => v.id === input.vehicleId);
  if (!admin && !vehicle) throw new ForbiddenError('not_owner');

  const settings = await garage.getSettings();
  const slot = await chosenSlot(settings, service, input.day, input.time);
  const money = splitDeposit(service.pricePence, settings.depositPercent); // BR-19

  return withTransaction(async (db) => {
    await repo.lockCheckoutAccount(actor.id, db);

    // T-43.2, BR-43: lock the vehicle (FOR SHARE) and check it again under the lock, before
    // any day or bay lock. Archiving waits for this transaction, and a checkout that waited
    // for an archive sees the vehicle archived and is refused.
    if (!admin && !(await vehicles.lockForBooking(actor.id, vehicle.id, { db }))) {
      throw new ForbiddenError('not_owner');
    }

    // BR-08: one open hold (CFG-14) and two active bookings (CFG-13), this one included.
    const counts = await repo.checkoutCounts(actor.id, db);
    if (counts.holds >= settings.maxCheckoutHolds) throw new CheckoutRefusedError('open_hold');
    if (!admin && counts.active >= settings.maxActiveBookings)
      throw new CheckoutRefusedError('booking_cap');

    // BR-07: the vehicle has no overlapping active booking.
    if (!admin && (await repo.vehicleHasOverlap(vehicle.id, slot.startAt, slot.endAt, db))) {
      throw new CheckoutRefusedError('vehicle_clash');
    }

    const hold = await allocateHold(
      db,
      {
        createdBy: actor.id,
        customerId: admin ? null : actor.id,
        vehicleId: vehicle?.id ?? null,
        registration: vehicle?.registrationNumber ?? null,
        adminNote,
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
        ...(admin ? { reason: adminNote, details: { depositPence: money.depositPence } } : {}),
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
 * - `late`: paid, but not settled yet (F/C-6.2). completeDeposit settles a late payment
 *   straight away (T-42.2), so this shows only until it has.
 * - `failed`: the payment failed and the slot was released (US-BK-03 AC2).
 * - `refunded`: paid too late, with no bay or technician free, so the deposit is being
 *   refunded in full (BR-16, TR-03).
 * - `expired`: the hold ended without a payment.

 * - `confirmed`: W-14, with the deposit invoice and the free-cancellation deadline.
 *
 * @param {{ id: string }} actor req.user
 * @param {string} bookingId
 * @throws {ForbiddenError} for anything not the customer's own booking (403)
 * @throws {NotFoundError} for a booking past the checkout pages (404)
 */
export async function getHold(actor, bookingId) {
  const admin = isStaffCheckout(actor);
  const settings = await garage.getSettings();
  const hold = await repo.findCustomerHold(
    bookingId,
    actor.id,
    settings.timeZone,
    undefined,
    admin,
  );
  if (!hold) throw new ForbiddenError('not_owner');
  if (!['PENDING_PAYMENT', 'EXPIRED', 'CONFIRMED'].includes(hold.status)) {
    throw new NotFoundError('not_a_checkout');
  }

  const grace = config.checkout.holdServerSeconds - config.checkout.holdTimerSeconds;
  const timerSeconds = hold.secondsLeft === null ? 0 : Math.max(0, hold.secondsLeft - grace);
  const deposit = await payments.depositState(bookingId);
  const view = viewFor(hold.status, deposit.status, timerSeconds);
  const result = { ...hold, timerSeconds, active: view === 'checkout', view, deposit };

  if (!admin && view === 'checkout') {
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
  if (status === 'EXPIRED') {
    if (depositStatus === 'FAILED') return 'failed';
    return depositStatus === 'SUCCEEDED' ? 'refunded' : 'expired'; // BR-16
  }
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
  const admin = isStaffCheckout(actor);
  const { requestId, paymentDeps } = options;

  const amountPence = await withTransaction(async (db) => {
    const booking = await repo.bookingForPayment(bookingId, actor.id, db, admin);
    if (!booking) throw new ForbiddenError('not_owner');
    if (!booking.holdValid) throw new HoldLapsedError(); // BR-15
    if (!admin) await accounts.saveBillingAddress(actor.id, billingAddress, { db }); // BR-48
    const deposit = await payments.startDeposit(
      { bookingId, amountPence: booking.depositPence, actor, requestId },
      { db },
    );
    if (deposit.status !== 'PENDING') throw new ConflictError('deposit_already_settled');
    return booking.depositPence;
  });

  const returnUrl = admin
    ? new URL(`/admin/book/hold/${bookingId}/continue`, config.staffBaseUrl).href
    : new URL(`book/hold/${bookingId}/return`, config.appBaseUrl).href;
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
 * - Paid, but the hold has lapsed or its bay or technician is gone (T-42.2, BR-16,
 *   F/C-6.2): see settleLatePayment. Confirmed if a bay and a technician are still free,
 *   otherwise EXPIRED with the deposit refunded in full; the refund is sent after the
 *   commit (BR-18).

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
  const admin = isStaffCheckout(actor);
  const { requestId, paymentDeps } = options;
  // Ownership first, without changing anything.
  const settings = await garage.getSettings();
  const seen = await repo.findCustomerHold(
    bookingId,
    actor.id,
    settings.timeZone,
    undefined,
    admin,
  );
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
  await applyDepositResult(seen, result, {
    customerId: actor.id,
    admin,
    actor,
    requestId,
    paymentDeps,
  });
}

/** BR-44: who did it. No actor means the system did (reconciliation, F/C-8). */
const actorFields = (actor) =>
  actor
    ? { actorType: 'USER', actorUserId: actor.id, actorRoleSnapshot: actor.role }
    : { actorType: 'SYSTEM' };

/**
 * F/C-1 step 3 once the gateway has given a definite answer: SUCCEEDED or FAILED. Used when the
 * customer comes back (completeDeposit) and when they never did (T-66, F/C-8). Safe to run twice.
 * @param {object} seen findCustomerHold's answer
 * @param {object} result from payments, with settle or fail
 * @param {{ customerId: string, actor?: { id: string, role: string }, requestId?: string,
 *   paymentDeps?: object }} context without `actor`, the audit events are the system's
 */
export async function applyDepositResult(
  seen,
  result,
  { customerId, admin = false, actor, requestId, paymentDeps },
) {
  const bookingId = seen.id;

  if (result.outcome === 'FAILED') {
    await withTransaction(async (db) => {
      await result.fail(db);
      // TR-03: the slot is released. Guarded: a booking already moved on stays as it is.
      if (await repo.expireCustomerHold(bookingId, customerId, db, admin)) {
        await audit.record(
          {
            ...actorFields(actor),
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

  // SUCCEEDED. Lock the vehicle (T-43.2, BR-43), then the booking's day (BR-12), then read
  // the booking again under them. A vehicle archived after its hold lapsed cannot be
  // booked: the payment is refunded (settleLatePayment).
  const { day } = seen;
  const refund = await withTransaction(async (db) => {
    const vehicleActive =
      admin || Boolean(await vehicles.lockForBooking(customerId, seen.vehicleId, { db }));
    await garage.lockDays([day], { db });
    const booking = await repo.bookingForPayment(bookingId, customerId, db, admin);
    if (booking.status === 'CONFIRMED') {
      await result.settle(db); // a repeated return: already confirmed
      return null;
    }
    const onTime =
      vehicleActive &&
      booking.holdValid &&
      booking.day === day &&
      (await technicianStillFree(booking, db));
    if (!onTime) {
      return settleLatePayment(booking, result, {
        db,
        customerId,
        actor,
        requestId,
        vehicleActive,
        admin,
      });
    }

    await result.settle(db, { invoice: await invoiceFor(booking, customerId, db) });
    await repo.confirmHold(bookingId, db); // TR-02
    await audit.record(confirmedEvent(bookingId, actor, requestId), db);
    return null;
  });

  // BR-18: the refund goes to the gateway only after the commit, outside any transaction.
  // A refusal goes to the admin queue (BR-28); no answer leaves it PENDING for F/C-8.
  if (refund) {
    await payments.sendDepositRefund(
      { transactionId: refund.transactionId, actor, requestId },
      { deps: paymentDeps },
    );
  }
}

/** ERD §5: the deposit invoice's snapshots, read under the caller's transaction. */
async function invoiceFor(booking, customerId, db) {
  if (booking.vehicleId === null) {
    const settings = await garage.getSettings({ db });
    return {
      customerName: 'Garage',
      billingAddress: settings.contactAddress || 'Garage address not configured',
      registration: null,
      serviceName: booking.serviceName,
    };
  }
  const billing = await accounts.getBillingDetails(customerId, { db });
  return {
    customerName: billing.fullName,
    billingAddress: billing.billingAddress,
    registration: booking.registration,
    serviceName: booking.serviceName,
  };
}

/** BR-44: the BOOKING_CONFIRMED audit event (TR-02). */
function confirmedEvent(bookingId, actor, requestId, reason) {
  return {
    ...actorFields(actor),
    action: 'BOOKING_CONFIRMED',
    entityType: 'BOOKING',
    entityId: bookingId,
    fromState: 'PENDING_PAYMENT',
    toState: 'CONFIRMED',
    reason,
    requestId,
  };
}

/**
 * T-42.2, BR-16, F/C-6.2: the deposit succeeded, but after the hold lapsed, or once the
 * hold's technician or bay was no longer free, or once its vehicle was archived. Runs
 * inside applyDepositResult's transaction, after the vehicle lock (T-43.2) and the day lock
 * (BR-12).
 *
 * - A bay and a technician are still free for the same slot (findLateSlot): record the
 *   charge, move the booking to them if they are new (BOOKING_REALLOCATED), confirm it
 *   (TR-02) and issue the deposit invoice.
 * - Otherwise: record the charge, the booking becomes EXPIRED (TR-03) and a refund of the
 *   whole deposit is started (BR-17: asking again gives the same refund row). No invoice
 *   is issued for a booking that is not going ahead, so the refund has no credit note.
 *
 * A booking that is no longer PENDING_PAYMENT (it expired before the money arrived) is
 * never brought back: TR-02 starts only from PENDING_PAYMENT, so it is refunded (EC-41).
 * Nor is a booking whose vehicle was archived after its hold lapsed (BR-43, EC-42).
 *
 * @returns {Promise<{ transactionId: string } | null>} the refund for the caller to send
 *   after the commit, or null when the booking was confirmed
 */
async function settleLatePayment(
  booking,
  result,
  { db, customerId, actor, requestId, vehicleActive, admin },
) {
  // T-43.2, BR-43: a vehicle archived after the hold lapsed is never booked.
  const slot =
    vehicleActive && booking.status === 'PENDING_PAYMENT'
      ? await findLateSlot(booking, db)
      : undefined;

  if (slot) {
    await result.settle(db, { invoice: await invoiceFor(booking, customerId, db) });
    await repo.confirmLateHold(booking.id, slot, db); // TR-02
    const changes = {};
    if (slot.bayNumber !== booking.bayNumber) {
      changes.bayNumber = { from: booking.bayNumber, to: slot.bayNumber };
    }
    if (slot.technicianId !== booking.technicianId) {
      changes.technicianId = { from: booking.technicianId, to: slot.technicianId };
    }
    if (Object.keys(changes).length > 0) {
      await audit.record(
        {
          ...actorFields(actor),
          action: 'BOOKING_REALLOCATED',
          entityType: 'BOOKING',
          entityId: booking.id,
          reason: 'LATE_PAYMENT',
          details: changes,
          requestId,
        },
        db,
      );
    }
    await audit.record(confirmedEvent(booking.id, actor, requestId, 'LATE_PAYMENT'), db);
    return null;
  }

  await result.settle(db); // the money is recorded, so the refund can go against it
  // TR-03, guarded: a booking that had already expired stays as it is.
  if (await repo.expireCustomerHold(booking.id, customerId, db, admin)) {
    await audit.record(
      {
        ...actorFields(actor),
        action: 'BOOKING_EXPIRED',
        entityType: 'BOOKING',
        entityId: booking.id,
        fromState: 'PENDING_PAYMENT',
        toState: 'EXPIRED',
        reason: 'LATE_PAYMENT_NO_SLOT',
        requestId,
      },
      db,
    );
  }
  return payments.startDepositRefund(
    { bookingId: booking.id, percent: 100, actor, requestId },
    { db },
  );
}

/**
 * BR-16, re-allocating if needed: the booking's own slot, checked again under the day
 * lock and leaving the booking itself out, as a reschedule does (BR-35): the slot has not
 * already started (BR-45 clock; EC-42), the day is not closed (BR-01), the vehicle has no other active booking then (BR-07), and a bay and a
 * technician are free for the whole slot (BR-05, BR-06). The booking keeps its own bay
 * and technician when they are still free; otherwise T-40's chooseBay (BR-10) and
 * chooseTechnician (BR-11) pick new ones. The chosen bay is locked after the day (BR-12).
 *
 * @param {{ random?: () => number }} [options] BR-11's tie-break, for tests
 * @returns {Promise<{ bayNumber: number, technicianId: string } | undefined>} undefined
 *   when nothing is free
 */
async function findLateSlot(booking, db, { random = Math.random } = {}) {
  // EC-42: a deposit that lands after the slot has started cannot book it.
  if (!booking.startsInFuture) return undefined;
  const slot = {
    day: booking.day,
    startAt: new Date(booking.startAt),
    endAt: new Date(booking.endAt),
  };
  const startIso = slot.startAt.toISOString();
  const endIso = slot.endAt.toISOString();
  const [closed, bays, technicians, active, unavailability, minutesByTechnician, clash] =
    await Promise.all([
      garage.listClosedDays(slot.day, slot.day, { db }),
      garage.listActiveBays({ db }),
      staff.listActiveTechnicians({ db }),
      repo.activeBookingsBetween(slot.startAt, slot.endAt, db),
      garage.listUnavailability(startIso, endIso, { db }),
      repo.technicianMinutesOnDay(slot.day, db),
      booking.vehicleId &&
        repo.vehicleHasOverlap(booking.vehicleId, slot.startAt, slot.endAt, db, {
          excludeBookingId: booking.id,
        }),
    ]);
  if (closed.length > 0 || clash) return undefined;

  // Leave the booking itself out: an unexpired hold still counts as active (BR-04).
  const others = active.filter((b) => b.id !== booking.id);
  if (booking.holdValid) {
    const own = minutesByTechnician.get(booking.technicianId) ?? 0;
    minutesByTechnician.set(booking.technicianId, own - booking.durationMinutes);
  }
  const windows = unavailability.map((u) => ({
    technicianId: u.technicianId,
    startAt: new Date(u.startAt),
    endAt: new Date(u.endAt),
  }));

  const bayNumbers = bays.map((b) => b.bayNumber);
  const ownBayFree =
    bayNumbers.includes(booking.bayNumber) &&
    !others.some((b) => b.bayNumber === booking.bayNumber && overlaps(b, slot));
  const bayNumber = ownBayFree ? booking.bayNumber : chooseBay(bayNumbers, others, slot);

  const pick = (technicianIds) =>
    chooseTechnician({
      technicianIds,
      bookings: others,
      unavailability: windows,
      minutesByTechnician,
      slot,
      random,
    });
  const activeIds = technicians.map((t) => t.id);
  const ownTechnicianFree =
    activeIds.includes(booking.technicianId) && pick([booking.technicianId]) !== undefined;
  const technicianId = ownTechnicianFree ? booking.technicianId : pick(activeIds);
  if (bayNumber === undefined || technicianId === undefined) return undefined;

  // BR-12: then the bay. A bay retired before we got its lock is no longer free.
  await garage.lockBays([bayNumber], { db });
  const stillActive = await garage.listActiveBays({ db });
  if (!stillActive.some((b) => b.bayNumber === bayNumber)) return undefined;
  return { bayNumber, technicianId };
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
  const admin = isStaffCheckout(actor);
  const settings = await garage.getSettings();
  const hold = await repo.findCustomerHold(
    bookingId,
    actor.id,
    settings.timeZone,
    undefined,
    admin,
  );
  if (!hold) throw new ForbiddenError('not_owner');
  // T-41: not while a payment is on its way or has been taken (F/C-6.1, F/C-6.2).
  const { status: depositStatus } = await payments.depositState(bookingId);
  if (depositStatus === 'PENDING' || depositStatus === 'SUCCEEDED') {
    throw new ConflictError('payment_in_flight');
  }

  await withTransaction(async (db) => {
    const changed = await repo.expireCustomerHold(bookingId, actor.id, db, admin);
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

function isStaffCheckout(actor) {
  if (actor?.role === 'CUSTOMER') return false;
  if (actor?.role === 'GARAGE_ADMIN' && actor.id) return true;
  throw new ForbiddenError('wrong_role');
}
