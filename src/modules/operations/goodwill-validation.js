/**
 * T-67.4 administrator goodwill refund validation.
 *
 * US-BK-14, BR-27, W-38, F/C-2.3
 *
 * The administrator supplies a refund percentage and reason.
 * Payment amounts, remaining refundable funds, transaction
 * identifiers and payment destinations are resolved server-side.
 */

import { z } from 'zod';

/**
 * Validate the booking identifier supplied through the route.
 */
export const goodwillBookingIdSchema = z.uuid('Invalid booking identifier.');

/**
 * Require a meaningful administrator reason.
 *
 * Apply the existing operations-module reason length convention
 * after removing surrounding whitespace.
 */
export const goodwillReasonSchema = z
  .string({
    error: 'Enter a reason for the goodwill refund.',
  })
  .trim()
  .min(1, 'Enter a reason for the goodwill refund.')
  .max(500, 'The refund reason must not exceed 500 characters.');

/**
 * F/C-2.3 requires a positive whole percentage from 1 to 100.
 *
 * Reject empty strings, decimals, scientific notation,
 * repeated form fields and non-numeric input.
 */
export const goodwillRefundPercentSchema = z
  .union(
    [
      z
        .string()
        .trim()
        .regex(/^[0-9]{1,3}$/, 'Enter a whole refund percentage between 1 and 100.')
        .transform((value) => Number(value)),
      z.number().int(),
    ],
    {
      error: 'Enter a whole refund percentage between 1 and 100.',
    },
  )
  .pipe(
    z
      .number()
      .int('Enter a whole refund percentage.')
      .min(1, 'The refund percentage must be at least 1.')
      .max(100, 'The refund percentage cannot exceed 100.'),
  );

/**
 * Retain only administrator-entered business fields.
 *
 * Actor identity comes from the authenticated session.
 * The booking identifier comes from the validated route.
 * Financial calculations and final refund limits remain
 * the responsibility of the payments module.
 */
export const goodwillRefundSchema = z.object({
  refundPercent: goodwillRefundPercentSchema,
  reason: goodwillReasonSchema,
});
