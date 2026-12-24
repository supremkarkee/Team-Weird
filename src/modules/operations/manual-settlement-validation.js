/**
 * T-68.4 administrator manual settlement validation.
 *
 * US-BK-15, BR-39, F/C-4.1, W-37, #107
 *
 * The garage administrator supplies an external reference
 * for a balance collected outside the application.
 *
 * Payment amounts, booking state and administrator identity
 * must be obtained from trusted server-side sources.
 */

import { z } from 'zod';

/**
 * Validate the booking identifier supplied through the route.
 */
export const manualSettlementBookingIdSchema = z.uuid('Invalid booking identifier.');

/**
 * External references are mandatory under BR-39.
 * Keep meaningful punctuation and internal spacing while
 * rejecting embedded control characters.
 */
export const externalReferenceSchema = z
  .string({
    error: 'Enter an external payment reference.',
  })
  .trim()
  .min(1, 'Enter an external payment reference.')
  .max(100, 'The external payment reference must not exceed 100 characters.')
  .refine(
    (value) => !/\p{Cc}/u.test(value),
    'Enter an external payment reference without control characters.',
  );

/**
 * Accept only the external payment reference.
 *
 * The payment module determines the outstanding amount.
 * The authenticated staff session supplies the administrator.
 * The validated route supplies the booking identifier.
 */
export const manualSettlementSchema = z.object({
  externalReference: externalReferenceSchema,
});
