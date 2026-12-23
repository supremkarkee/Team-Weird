// T-58.3, US-BK-12, W-32, #96
// Administrator authorisation and booking eligibility checks.

import { z } from 'zod';

import { ConflictError, ForbiddenError } from '../../shared/errors.js';
import * as bookings from '../bookings/index.js';

const administratorSchema = z.object({
  id: z.uuid(),
  role: z.literal('GARAGE_ADMIN'),
});

const eligibleStatuses = new Set(['CONFIRMED', 'REASSIGNMENT_REQUIRED']);

/**
 * Require a trusted garage administrator identity.
 * Identity must originate from the authenticated session.
 *
 * @param {object} actor Authenticated staff identity.
 * @throws {ForbiddenError} Invalid identity or insufficient permissions.
 */
function requireGarageAdministrator(actor) {
  if (!administratorSchema.safeParse(actor).success) {
    throw new ForbiddenError('wrong_role');
  }
}

/**
 * Retrieve a booking eligible for reassignment or rescheduling.
 * Booking ownership and state transitions remain with Bookings.
 *
 * @param {string} bookingId Booking UUID.
 * @param {{id: string, role: string}} actor Trusted session identity.
 * @param {{db?: object}} [options] Optional database connection.
 * @returns {Promise<object>} Eligible booking details.
 * @throws {ForbiddenError} Unauthorised administrator.
 * @throws {ConflictError} Booking cannot be moved.
 */
export async function getEligibleBooking(bookingId, actor, { db } = {}) {
  requireGarageAdministrator(actor);

  const booking = await bookings.get(bookingId, actor, { db });

  if (!eligibleStatuses.has(booking.status)) {
    throw new ConflictError('not_movable');
  }

  return booking;
}
