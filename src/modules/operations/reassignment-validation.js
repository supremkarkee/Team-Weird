// T-58.3, US-BK-12, W-32
// Server-side validation for booking reassignment and rescheduling.

import { z } from 'zod';

// Match the UUID format accepted by the public booking interfaces.
const uuidPattern = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

// Validate the booking identifier supplied through the route.
export const bookingIdSchema = z.object({
  bookingId: z.string().regex(uuidPattern, 'Invalid booking reference.'),
});

// Only accept a technician identifier in the expected UUID format.
const technicianId = z.string().regex(uuidPattern, 'Choose a technician.');

// BR-44: Every reassignment and rescheduling action requires a reason.
const reason = z
  .string()
  .trim()
  .min(1, 'Enter a reason for this change.')
  .max(500, 'The reason must contain no more than 500 characters.');

// US-BK-12: Reassign an existing booking to another technician.
export const reassignmentSchema = z.object({
  technicianId,
  reason,
});

// W-32: Validate the proposed appointment date and time.
export const appointmentSchema = z.object({
  day: z.iso
    .date('Enter a valid appointment date.')
    .refine((day) => !day.startsWith('0000'), 'Enter a valid appointment date.'),

  time: z.string().regex(/^([01]\d|2[0-3]):00$/, 'Select a time on the hour.'),
});

// US-BK-12: Reschedule an appointment with a selected technician.
// The service will convert garage-local date and time into an instant.
export const reschedulingSchema = appointmentSchema.extend({
  technicianId,
  reason,
});
