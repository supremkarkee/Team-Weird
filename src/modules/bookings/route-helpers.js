// Shared by the customer's booking routers: /book (routes.js) and /bookings
// (my-bookings-routes.js).
import { ForbiddenError, ValidationError } from '../../shared/errors.js';
import { validate } from '../../shared/validate.js';

import { bookingIdSchema } from './validation.js';

/** A garage-local calendar date, e.g. Monday 4 January 2027. */
export const longDate = new Intl.DateTimeFormat('en-GB', {
  weekday: 'long',
  day: 'numeric',
  month: 'long',
  year: 'numeric',
  timeZone: 'UTC', // already a garage-local calendar date
});

/** W-14, W-17: the free-cancellation deadline, in UK time (CFG-01). */
export const dateTime = new Intl.DateTimeFormat('en-GB', {
  weekday: 'long',
  day: 'numeric',
  month: 'long',
  hour: '2-digit',
  minute: '2-digit',
  timeZone: 'Europe/London',
});

/** A malformed booking ID gets the same 403 as someone else's (US-VEH-02 AC3 pattern). */
export function validateBookingId(params) {
  try {
    return validate(bookingIdSchema, params);
  } catch (err) {
    if (err instanceof ValidationError) throw new ForbiddenError('not_owner');
    throw err;
  }
}
