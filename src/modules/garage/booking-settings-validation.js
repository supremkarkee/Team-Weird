// T-23.1: W-36 booking settings submitted by the staff form.
import { z } from 'zod';

// PostgreSQL int columns store at most 2,147,483,647.
function wholeNumber(min, message, max = 2147483647) {
  return z
    .union(
      [
        z
          .string()
          .trim()
          .regex(/^[0-9]{1,10}$/),
        z.number().int(),
      ],
      { error: message },
    )
    .transform(Number)
    .pipe(z.number().int().min(min, message).max(max, message));
}

// Unknown fields are stripped. In particular, the client cannot set updated_by.
export const bookingSettingsSchema = z.object({
  depositPercent: wholeNumber(1, 'Enter a whole deposit percentage from 1 to 99.', 99),
  maxActiveBookings: wholeNumber(
    1,
    'Enter a whole number of active bookings from 1 to 2147483647.',
  ),
  maxCheckoutHolds: wholeNumber(1, 'Enter a whole number of checkout holds from 1 to 2147483647.'),
  noShowGraceMinutes: wholeNumber(0, 'Enter a whole number of grace minutes from 0 to 2147483647.'),
});
