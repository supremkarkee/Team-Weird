import { z } from 'zod';
import { optional } from '../../shared/validate.js';

export const statuses = [
  'PENDING_PAYMENT',
  'CONFIRMED',
  'REASSIGNMENT_REQUIRED',
  'COMPLETED',
  'NO_SHOW',
  'CUSTOMER_CANCELLED',
  'CANCELLED_ADMIN',
  'EXPIRED',
  'UNRESOLVED',
];
const day = optional(
  z.iso
    .date('Enter a valid date')
    .refine((value) => !value.startsWith('0000'), 'Enter a valid date'),
);

// W-30: reject repeated or unknown keys. T-98 validates the typed filters again.
export const searchSchema = z
  .strictObject(
    {
      fromDay: day,
      toDay: day,
      status: optional(z.enum(statuses, 'Choose a booking status')),
      technicianId: optional(z.uuid('Choose a technician')),
      bayNumber: optional(
        z
          .string()
          .regex(/^[1-9]\d*$/, 'Choose a bay')
          .transform(Number)
          .pipe(z.int32().positive()),
      ),
      registrationNumber: optional(z.string().trim().max(32, 'Enter a valid registration')),
    },
    'Use only the booking search filters',
  )
  .refine((f) => !f.fromDay || !f.toDay || f.fromDay <= f.toDay, {
    path: ['toDay'],
    message: 'End date must not be before start date.',
  });
