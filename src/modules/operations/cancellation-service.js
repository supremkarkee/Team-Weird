/**
 * T-59.3 / #97
 * Administrator booking cancellation.
 *
 * US-BK-13, BR-26, W-33.
 *
 * Access decisions use the authenticated session actor.
 * Booking information is retrieved through the public
 * bookings module contract.
 */

import { z } from 'zod';

import * as bookings from '../bookings/index.js';

import { ConflictError, ForbiddenError, NotFoundError } from '../../shared/errors.js';

import { cancellationBookingIdSchema } from './cancellation-validation.js';

const actorIdSchema = z.uuid();

const cancellableStatuses = new Set(['CONFIRMED', 'REASSIGNMENT_REQUIRED']);

/**
 * Require a trusted garage administrator identity.
 *
 * @param {{id: string, role: string}} actor
 * @returns {void}
 */
export function requireCancellationAdmin(actor) {
  if (actor?.role !== 'GARAGE_ADMIN' || !actorIdSchema.safeParse(actor.id).success) {
    throw new ForbiddenError('wrong_role');
  }
}

/**
 * Determine whether a booking status permits cancellation.
 *
 * Administrators may cancel eligible bookings regardless
 * of the appointment start time.
 *
 * @param {string} status
 * @returns {boolean}
 */
export function isCancellationEligible(status) {
  return cancellableStatuses.has(status);
}

/**
 * Reject bookings that cannot be cancelled.
 *
 * @param {{status: string}} booking
 * @returns {void}
 */
export function requireCancellableBooking(booking) {
  if (!isCancellationEligible(booking?.status)) {
    throw new ConflictError('not_cancellable');
  }
}

/**
 * Retrieve the minimum booking information required
 * by the administrator cancellation interface.
 *
 * The final cancellation action remains responsible for
 * checking eligibility again under transaction protection.
 *
 * @param {string} bookingId
 * @param {{id: string, role: string}} actor
 * @param {{db?: object}} [options]
 * @returns {Promise<object>}
 */
export async function getCancellationBooking(bookingId, actor, { db } = {}) {
  requireCancellationAdmin(actor);

  const identifier = cancellationBookingIdSchema.safeParse(bookingId);

  if (!identifier.success) {
    throw new NotFoundError();
  }

  const booking = await bookings.get(identifier.data, actor, { db });

  requireCancellableBooking(booking);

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
