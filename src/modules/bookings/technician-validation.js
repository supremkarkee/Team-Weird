import { z } from 'zod';
import { optional } from '../../shared/validate.js';
import { BOOKING_STATUSES } from './validation.js';

// US-BK-09: identity never comes from the query string. Unknown filters are dropped.
export const technicianJobFiltersSchema = z.object({
  day: optional(
    z.iso.date('Enter a valid date').refine((day) => !day.startsWith('0000'), 'Enter a valid date'),
  ),
  status: optional(z.enum(BOOKING_STATUSES, { message: 'Choose a booking status' })),
});

export const technicianActorSchema = z.object({
  id: z.uuid(),
  role: z.literal('TECHNICIAN'),
});

export const technicianJobIdSchema = z.uuid();
