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
import { MAX_PENCE } from '../../shared/money.js';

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

/**
 * T-67.4 / BR-27 / F/C-2.3.
 *
 * The expected refundable amount represents the financial
 * snapshot displayed when the administrator opened W-38.
 *
 * It is an untrusted comparison value. The payments module
 * independently retrieves and verifies the current balance.
 *
 * Never use this field to calculate or authorise a refund.
 */
const balanceError = 'Refund information is invalid. Reload the booking and try again.';

export const expectedRefundablePenceSchema = z
  .union(
    [
      z
        .string()
        .regex(/^(0|[1-9][0-9]{0,9})$/, balanceError)
        .transform((value) => Number(value)),
      z.number().int().nonnegative(),
    ],
    {
      error: balanceError,
    },
  )
  .pipe(z.number().int(balanceError).min(0, balanceError).max(MAX_PENCE, balanceError));

/**
 * Complete administrator refund submission for T-64.
 *
 * Only the percentage, mandatory reason and expected financial
 * snapshot are accepted. Administrator identity, transaction
 * references and actual financial amounts remain server-owned.
 */
export const goodwillSubmissionSchema = goodwillRefundSchema.extend({
  expectedRefundablePence: expectedRefundablePenceSchema,
});
