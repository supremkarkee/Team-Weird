// T-59.3 / US-BK-13 / W-33 / #97
// Server-side validation for administrator booking cancellation.

import { z } from 'zod';

/**
 * Validate the booking identifier supplied through the route.
 */
export const cancellationBookingIdSchema = z.uuid('Invalid booking identifier.');

/**
 * Administrator reasons are mandatory and must comply with
 * the existing T-94 cancellation requirements.
 */
export const cancellationReasonSchema = z
  .string({
    error: 'Enter a reason for cancellation.',
  })
  .trim()
  .min(1, 'Enter a reason for cancellation.')
  .max(500, 'The cancellation reason must not exceed 500 characters.');

/**
 * Accept whole refund percentages between 0 and 100.
 *
 * Empty values must not be converted into a zero-percent refund.
 * Decimal values, scientific notation and non-numeric values
 * are rejected before conversion.
 */
export const refundPercentSchema = z
  .union(
    [
      z
        .string()
        .trim()
        .regex(/^[0-9]{1,3}$/)
        .transform((value) => Number(value)),
      z.number().int(),
    ],
    {
      error: 'Enter a whole refund percentage between 0 and 100.',
    },
  )
  .pipe(
    z
      .number()
      .int('Enter a whole refund percentage.')
      .min(0, 'The refund percentage cannot be below 0.')
      .max(100, 'The refund percentage cannot exceed 100.'),
  );

/**
 * Only permitted administrator-controlled cancellation fields
 * are returned to the application service.
 *
 * Administrator identity, booking ownership, deposit amounts
 * and payment information are obtained separately from trusted
 * application sources.
 */
export const adminCancellationSchema = z.object({
  reason: cancellationReasonSchema,
  refundPercent: refundPercentSchema,
});
