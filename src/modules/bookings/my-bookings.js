// T-54, US-BK-07: a customer's own bookings (W-15).
import { ForbiddenError } from '../../shared/errors.js';
import * as garage from '../garage/index.js';

import * as repo from './repository.js';
import { longDate } from './route-helpers.js';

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
 *   `link`, the page that shows it
 * @throws {ForbiddenError} not a customer (403)
 */
export async function listMyBookings(actor, filters) {
  if (actor?.role !== 'CUSTOMER') throw new ForbiddenError('wrong_role');
  const { timeZone } = await garage.getSettings();
  const bookings = await repo.findCustomerBookings(actor.id, filters, timeZone); // SEC1
  return bookings.map((b) => ({ ...b, statusLabel: STATUS_LABELS[b.status], link: linkFor(b) }));
}

/**
 * T-100, W-07: the customer's own upcoming bookings.
 * @see index.js for the contract
 */
export async function listUpcoming(actor) {
  if (actor?.role !== 'CUSTOMER') throw new ForbiddenError('wrong_role');
  const { timeZone } = await garage.getSettings();
  const bookings = await repo.findUpcomingBookings(actor.id, timeZone); // SEC1
  return bookings.map((b) => ({
    ...b,
    statusLabel: STATUS_LABELS[b.status],
    dateLabel: longDate.format(new Date(`${b.day}T00:00:00Z`)),
  }));
}

/** Checkouts are shown by W-13, which says why one ended and any refund (BR-16); the rest by W-16. */
function linkFor({ id, status }) {
  if (status === 'PENDING_PAYMENT') return { href: `/book/hold/${id}`, text: 'Go to checkout' };
  if (status === 'EXPIRED') return { href: `/book/hold/${id}`, text: 'View' };
  return { href: `/bookings/${id}`, text: 'View' };
}
