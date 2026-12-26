import { z } from 'zod';

// US-ACC-03: the account service supplies the customer UUID from its trusted session.
export const customerIdSchema = z.uuid();

// T-64: input from Pair 3's screens. The booking comes from the route, the admin from the
// session, and every amount from the database.
export const bookingIdSchema = z.uuid();
export const transactionIdSchema = z.uuid();

const WHOLE_PERCENT = 'Enter a whole refund percentage from 1 to 100.';

// US-BK-14, F/C-2.3 V3. expectedRefundablePence is what W-38 showed. It is only compared,
// never used as an amount.
export const goodwillRefundSchema = z.object({
  refundPercent: z
    .number(WHOLE_PERCENT)
    .int(WHOLE_PERCENT)
    .min(1, WHOLE_PERCENT)
    .max(100, WHOLE_PERCENT),
  reason: z
    .string('Enter a reason for the refund.')
    .trim()
    .min(1, 'Enter a reason for the refund.')
    .max(500, 'Keep the reason to 500 characters.'),
  expectedRefundablePence: z.number('Reload the page and try again.').int().min(0),
});

// US-BK-15, BR-39; also F/C-8's refund made outside the system.
export const externalReferenceInputSchema = z.object({
  externalReference: z
    .string('Enter the payment reference.')
    .trim()
    .min(1, 'Enter the payment reference.')
    .max(100, 'Keep the payment reference to 100 characters.')
    .refine((value) => !/\p{Cc}/u.test(value), 'Use only letters, numbers and punctuation.'),
});
