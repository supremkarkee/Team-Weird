/**
 * T-67.4 protected administrator goodwill refund booking retrieval.
 *
 * US-BK-14, BR-27, MS-BK-09, W-38, F/C-2.3
 *
 * Booking information is obtained through the public bookings
 * interface. Payment calculations remain in the payments module.
 */

import * as bookings from '../bookings/index.js';

import { prepareGoodwillRequest, requireGoodwillEligibleBooking } from './goodwill-eligibility.js';

/**
 * Restrict the returned information to the fields needed for
 * the administrator goodwill refund booking summary.
 *
 * Exclude private notes, customer identifiers, vehicle details,
 * registration numbers and unrelated staff identifiers.
 *
 * @param {object} booking Trusted booking detail.
 * @returns {object} Restricted booking summary.
 */
function createGoodwillBookingSummary(booking) {
  return {
    id: booking.id,
    day: booking.day,
    startAt: booking.startAt,
    endAt: booking.endAt,
    serviceNameSnapshot: booking.serviceNameSnapshot,
    bayNumber: booking.bayNumber,
    status: booking.status,
    balanceStatus: booking.balanceStatus,
  };
}

/**
 * Retrieve an eligible booking for the W-38 refund interface.
 *
 * Authorisation and identifier validation precede booking access.
 * Opening the interface does not change booking or payment records.
 *
 * Status eligibility does not establish financial eligibility.
 * Remaining refundable funds must be determined by payments.
 *
 * @param {unknown} bookingId Booking identifier from the route.
 * @param {{id: string, role: string}} actor Trusted staff identity.
 * @param {{db?: object}} [options] Optional database dependency.
 * @returns {Promise<object>} Restricted eligible booking summary.
 */
export async function getGoodwillBooking(bookingId, actor, { db } = {}) {
  const request = prepareGoodwillRequest(bookingId, actor);

  const booking = await bookings.get(request.bookingId, request.actor, { db });

  requireGoodwillEligibleBooking(booking);

  return createGoodwillBookingSummary(booking);
}
