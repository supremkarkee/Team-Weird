import { z } from 'zod';
import { optional } from '../../shared/validate.js';

// W-29: historical and future days are allowed; no booking-horizon restriction.
export const dayScheduleSchema = z.object({
  day: optional(
    z.iso.date('Enter a valid date').refine((day) => !day.startsWith('0000'), 'Enter a valid date'),
  ),
});
