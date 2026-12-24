/**
 * T-68.4 administrator manual settlement booking service.
 *
 * US-BK-15, BR-39, MS-BK-09, F/C-4.1, W-37, #107
 *
 * Booking information is retrieved through the public bookings
 * interface. Financial processing belongs to the payments module.
 */

import * as bookings from '../bookings/index.js';

import {
  prepareSettlementRequest,
  requireOutstandingBooking,
} from './manual-settlement-eligibility.js';

/**
 * Retrieve an outstanding booking for manual settlement.
 *
 * Authorise the authenticated administrator before accessing
 * booking records. Expose only the booking information needed
 * by the settlement interface.
 *
 * Financial amounts must come from the payments module.
 *
 * @param {string} bookingId Booking identifier from the route.
 * @param {{id: string, role: string}} actor Authenticated session identity.
 * @param {{db?: object}} [options] Optional database dependency.
 * @returns {Promise<object>} Restricted settlement booking summary.
 */
export async function getSettlementBooking(bookingId, actor, { db } = {}) {
  const request = prepareSettlementRequest(bookingId, actor);

  const booking = await bookings.get(request.bookingId, request.actor, { db });

  requireOutstandingBooking(booking);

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
