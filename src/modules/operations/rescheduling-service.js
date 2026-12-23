// T-58.3, US-BK-12, BR-02, BR-35, BR-44, BR-45, BR-47, W-32, #96
// Administrator-controlled booking rescheduling.

import { z } from 'zod';

import { ForbiddenError, ValidationError } from '../../shared/errors.js';

import { validate } from '../../shared/validate.js';

import * as bookings from '../bookings/index.js';
import * as garage from '../garage/index.js';

import { bookingIdSchema, reschedulingSchema } from './reassignment-validation.js';

import { resolveAppointmentStart } from './rescheduling-repository.js';

const administratorSchema = z.object({
  id: z.uuid(),
  role: z.literal('GARAGE_ADMIN'),
});

/**
 * Reschedule a booking through the public Bookings interface.
 *
 * The authenticated administrator identity is obtained from
 * the session. Browser-supplied identity, booking state,
 * financial values and bay allocation are ignored.
 *
 * Bookings remains responsible for transaction locking,
 * booking eligibility, operating hours, availability,
 * automatic bay allocation and audit recording.
 *
 * @param {string} bookingId Booking UUID from the route.
 * @param {object} input Submitted rescheduling form.
 * @param {{id: string, role: string}} actor Trusted session identity.
 * @returns {Promise<void>} Resolves after successful rescheduling.
 */
export async function rescheduleBooking(bookingId, input, actor) {
  // Reject unauthorised actors before processing submitted data.
  if (!administratorSchema.safeParse(actor).success) {
    throw new ForbiddenError('wrong_role');
  }

  const reference = validate(bookingIdSchema, { bookingId });

  const validated = validate(reschedulingSchema, input ?? {});

  // Obtain the time zone from trusted garage configuration.
  const settings = await garage.getSettings();

  const startAt = await resolveAppointmentStart(validated.day, validated.time, settings.timeZone);

  if (!startAt) {
    throw new ValidationError({
      time: 'Choose a valid, unambiguous appointment time.',
    });
  }

  // Delegate the guarded booking transition to its owning module.
  await bookings.reschedule(
    reference.bookingId.toLowerCase(),
    {
      startAt,
      technicianId: validated.technicianId.toLowerCase(),
      reason: validated.reason,
    },
    actor,
  );
}
