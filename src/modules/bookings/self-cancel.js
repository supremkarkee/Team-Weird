// T-53, US-BK-04, US-BK-05, F/C-2.1: a customer cancels their own booking (W-17).
import * as audit from '../../shared/audit.js';
import { withTransaction } from '../../shared/db.js';
import { ConflictError, ForbiddenError } from '../../shared/errors.js';
import * as garage from '../garage/index.js';
import * as payments from '../payments/index.js';

import * as repo from './repository.js';

const CANCELLABLE = ['CONFIRMED', 'REASSIGNMENT_REQUIRED']; // BR-23

/**
 * W-17 for one of the customer's own bookings. `view` is what the page shows:
 * - `open`: inside the window (BR-23), so it can be cancelled for a full deposit refund;
 * - `closed`: the window has passed; the customer contacts the garage (BR-25);
 * - `refunded`: cancelled by the customer, and the deposit is refunded;
 * - `refund_pending`: cancelled by the customer; the refund is not finished, or failed and is
 *   with the garage (BR-28);
 * - `not_cancellable`: any other status.
 *
 * @param {{ id: string, role: string }} actor req.user
 * @param {string} bookingId a UUID
 * @throws {ForbiddenError} not a customer, or not their own booking (403)
 */
export async function getCancellation(actor, bookingId) {
  requireCustomer(actor);
  const settings = await garage.getSettings();
  const booking = await repo.bookingForSelfCancel(query(actor, bookingId, settings));
  if (!booking) throw new ForbiddenError('not_owner');

  const refund =
    booking.status === 'CUSTOMER_CANCELLED' ? await payments.depositRefundState(bookingId) : null;
  return {
    ...booking,
    view: viewFor(booking, refund),
    refund,
    contact: { phone: settings.contactPhone, email: settings.contactEmail },
  };
}

function viewFor({ status, insideWindow }, refund) {
  if (status === 'CUSTOMER_CANCELLED') {
    return refund.status === 'SUCCEEDED' ? 'refunded' : 'refund_pending';
  }
  if (!CANCELLABLE.includes(status)) return 'not_cancellable';
  return insideWindow ? 'open' : 'closed';
}

/**
 * US-BK-04 AC1, US-BK-05 AC1, F/C-2.1: cancel inside the CFG-12 window.
 *
 * One transaction: read the booking under a row lock, check the status and the window
 * (BR-23, database clock), set CUSTOMER_CANCELLED (TR-08, TR-09), which frees the slot, and
 * add the PENDING refund of the whole deposit. Only after it commits is the gateway asked
 * (BR-18), so the booking stays cancelled whatever the refund does (BR-28).
 *
 * No calendar_day lock: cancelling only frees a slot. The row lock makes a second cancel,
 * or an admin's change to the same booking, wait and then see the new status.
 *
 * @param {{ id: string, role: string }} actor req.user
 * @param {string} bookingId a UUID
 * @param {{ requestId?: string, paymentDeps?: object }} [options] paymentDeps: tests only
 * @returns {Promise<{ refund: 'SUCCEEDED' | 'FAILED' | 'UNKNOWN' }>}
 * @throws {ForbiddenError} not a customer, or not their own booking (403)
 * @throws {ConflictError} 'not_cancellable' (status) or 'window_closed' (409)
 */
export async function cancelOwnBooking(actor, bookingId, { requestId, paymentDeps } = {}) {
  requireCustomer(actor);
  const settings = await garage.getSettings();

  const refund = await withTransaction(async (db) => {
    const booking = await repo.bookingForSelfCancel(query(actor, bookingId, settings), db, {
      lock: true,
    });
    if (!booking) throw new ForbiddenError('not_owner');
    if (!CANCELLABLE.includes(booking.status)) throw new ConflictError('not_cancellable');
    if (!booking.insideWindow) throw new ConflictError('window_closed');

    if (!(await repo.cancelByCustomer(bookingId, actor.id, booking.status, db))) {
      throw new ConflictError('not_cancellable');
    }
    await audit.record(
      {
        actorType: 'USER',
        actorUserId: actor.id,
        actorRoleSnapshot: actor.role,
        action: 'BOOKING_CANCELLED_BY_CUSTOMER',
        entityType: 'BOOKING',
        entityId: bookingId,
        fromState: booking.status,
        toState: 'CUSTOMER_CANCELLED',
        requestId,
      },
      db,
    );
    const started = await payments.startDepositRefund({ bookingId, actor, requestId }, { db });
    // A confirmed booking always has a paid deposit (TR-02). Never cancel without its refund.
    if (!started) throw new Error('A confirmed booking has no paid deposit to refund');
    return started;
  });

  const sent = await payments.sendDepositRefund(
    { transactionId: refund.transactionId, actor, requestId },
    { deps: paymentDeps },
  );
  return { refund: sent.outcome };
}

function requireCustomer(actor) {
  if (actor?.role !== 'CUSTOMER') throw new ForbiddenError('wrong_role');
}

const query = (actor, bookingId, settings) => ({
  bookingId,
  customerId: actor.id, // SEC1: from the session, never the request
  windowMinutes: settings.selfCancelMinutes,
  timeZone: settings.timeZone,
});
