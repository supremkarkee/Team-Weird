// T-58.3, US-BK-12, BR-35, BR-44, BR-47, W-32, #96
// Administrator authorisation, booking eligibility and reassignment.

import { z } from 'zod';

import { ConflictError, ForbiddenError } from '../../shared/errors.js';
import { validate } from '../../shared/validate.js';

import * as bookings from '../bookings/index.js';

import { bookingIdSchema, reassignmentSchema } from './reassignment-validation.js';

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

/**
 * Reassign an existing booking to a selected technician.
 *
 * Operations validates the submitted input and trusted actor.
 * Bookings owns transaction locking, availability verification,
 * booking transitions and audit recording.
 *
 * @param {string} bookingId Booking UUID from the route.
 * @param {object} input Submitted reassignment form.
 * @param {{id: string, role: string}} actor Trusted session identity.
 * @returns {Promise<void>} Resolves after a successful reassignment.
 */
export async function reassignBooking(bookingId, input, actor) {
  // Check permissions before processing submitted identifiers.
  requireGarageAdministrator(actor);

  const reference = validate(bookingIdSchema, { bookingId });

  // Allow only the technician identifier and administrator reason.
  const validated = validate(reassignmentSchema, input ?? {});

  // Use the public Bookings interface for the guarded write.
  // Availability and eligibility are rechecked inside its transaction.
  await bookings.reassign(
    reference.bookingId.toLowerCase(),
    {
      technicianId: validated.technicianId.toLowerCase(),
      reason: validated.reason,
    },
    actor,
  );
}
