import { z } from 'zod';
import { optional } from '../../shared/validate.js';

// US-BK-10 / ERD Section 4: per-visit mileage belongs on the service record.
export const completionSchema = z.object({
  workNotes: z.string({ message: 'Enter work notes' }).trim().min(1, 'Enter work notes'),
  mileageAtService: optional(
    z
      .union([z.string(), z.number()], { message: 'Enter a whole mileage' })
      .pipe(
        z.coerce
          .number({ message: 'Enter a whole mileage' })
          .int('Enter a whole mileage')
          .min(0, 'Mileage cannot be negative')
          .max(2147483647, 'Mileage is too large'),
      ),
  ),
});
