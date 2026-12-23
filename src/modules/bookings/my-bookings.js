// T-54, US-BK-07: a customer's own bookings (W-15).
import { ForbiddenError } from '../../shared/errors.js';
import * as garage from '../garage/index.js';

import * as repo from './repository.js';

/** What each status is called on the customer's pages, in the order the filter lists them. */
export const STATUS_LABELS = Object.freeze({
  PENDING_PAYMENT: 'Checkout not finished',
  CONFIRMED: 'Confirmed',
  REASSIGNMENT_REQUIRED: 'Being rearranged by the garage',
  COMPLETED: 'Completed',
  CUSTOMER_CANCELLED: 'Cancelled by you',
  CANCELLED_ADMIN: 'Cancelled by the garage',
  NO_SHOW: 'No-show',
  UNRESOLVED: 'Not rearranged in time',
  EXPIRED: 'Checkout ended',
});

/**
 * US-BK-07 AC1: the customer's own bookings, latest date first. Without a status filter,
 * EXPIRED checkouts are left out.
 * @param {{ id: string, role: string }} actor req.user
 * @param {{ status?: string, fromDay?: string, toDay?: string, search?: string }} filters
 *   validated (myBookingsSchema)
 * @returns {Promise<object[]>} see repository.findCustomerBookings, with `statusLabel` and
 *   `link`, the page that shows the booking now, if there is one
 * @throws {ForbiddenError} not a customer (403)
 */
export async function listMyBookings(actor, filters) {
  if (actor?.role !== 'CUSTOMER') throw new ForbiddenError('wrong_role');
  const { timeZone } = await garage.getSettings();
  const bookings = await repo.findCustomerBookings(actor.id, filters, timeZone); // SEC1
  return bookings.map((b) => ({ ...b, statusLabel: STATUS_LABELS[b.status], link: linkFor(b) }));
}

// Until the booking's own page (W-16, T-55), each status links to the page that has it.
function linkFor({ id, status }) {
  switch (status) {
    case 'PENDING_PAYMENT':
      return { href: `/book/hold/${id}`, text: 'Go to checkout' }; // W-13
    case 'EXPIRED': // W-13: why it ended, and any refund (BR-16)
    case 'CONFIRMED': // W-14
      return { href: `/book/hold/${id}`, text: 'View' };
    case 'REASSIGNMENT_REQUIRED': // W-17: cancel, or the garage's contact details (US-BK-05)
      return { href: `/bookings/${id}/cancel`, text: 'Cancel' };
    case 'CUSTOMER_CANCELLED':
      return { href: `/bookings/${id}/cancel`, text: 'View refund' }; // W-17
    default:
      return undefined;
  }
}
