// T-55, US-BK-08, US-BK-04 AC2, US-BK-05 AC1: one of the customer's own bookings (W-16).
import { ForbiddenError } from '../../shared/errors.js';
import * as garage from '../garage/index.js';
import * as payments from '../payments/index.js';

import { STATUS_LABELS } from './my-bookings.js';
import * as repo from './repository.js';

const UPCOMING = ['CONFIRMED', 'REASSIGNMENT_REQUIRED'];

/**
 * W-16: the booking, its money, and what the customer can do about it.
 * `cancel` is `open` inside the self-cancel window (BR-23), `closed` after it (BR-25), and
 * null when there is nothing left to cancel.
 * `remainingPence` is what is still to be paid: the balance until it is settled, and nothing
 * once the booking will not go ahead, because no balance is ever charged then (BR-40).
 *
 * @param {{ id: string, role: string }} actor req.user
 * @param {string} bookingId a UUID
 * @returns {Promise<object | null>} null for a checkout that is not a booking yet, or never
 *   became one: W-13 shows those
 * @throws {ForbiddenError} not a customer, or not their own booking (403)
 */
export async function getMyBooking(actor, bookingId) {
  if (actor?.role !== 'CUSTOMER') throw new ForbiddenError('wrong_role');
  const settings = await garage.getSettings();
  const booking = await repo.customerBookingDetail({
    bookingId,
    customerId: actor.id, // SEC1: from the session, never the request
    windowMinutes: settings.selfCancelMinutes,
    timeZone: settings.timeZone,
  });
  if (!booking) throw new ForbiddenError('not_owner');
  if (['PENDING_PAYMENT', 'EXPIRED'].includes(booking.status)) return null;

  const upcoming = UPCOMING.includes(booking.status);
  const owed = upcoming || booking.status === 'COMPLETED';
  return {
    ...booking,
    statusLabel: STATUS_LABELS[booking.status],
    cancel: upcoming ? (booking.insideWindow ? 'open' : 'closed') : null,
    remainingPence: owed && booking.balanceStatus !== 'SETTLED' ? booking.balancePence : 0,
    account: await payments.bookingAccount(bookingId),
    contact: { phone: settings.contactPhone, email: settings.contactEmail },
  };
}
