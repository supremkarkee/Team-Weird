// T-25, US-BK-01: the booking steps' query strings (W-11, W-12). T-39: the checkout hold (W-13). The schemas are the
// allowlist: any other parameter is dropped by validate() (NFR-SEC-02).
import { z } from 'zod';

import { optional } from '../../shared/validate.js';

const uuid = (message) => z.string({ message }).uuid(message);

/** W-11 can be reopened with the previous choices preselected; both are optional. */
export const serviceStepSchema = z.object({
  vehicleId: uuid('Choose a vehicle').optional(),
  serviceId: uuid('Choose a service').optional(),
});

/** W-12 needs a vehicle and a service; a chosen date is optional. */
export const dateStepSchema = z.object({
  vehicleId: uuid('Choose a vehicle'),
  serviceId: uuid('Choose a service'),
  day: z
    .string()
    .regex(/^\d{4}-\d{2}-\d{2}$/, 'Choose a date from the calendar')
    .optional(),
});
/**
 * US-BK-02: starting checkout from W-12. Only the choice itself: price, deposit,
 * bay and technician are never accepted from the browser (BR-13, NFR-SEC-02).
 */
export const holdSchema = z.object({
  vehicleId: uuid('Choose a vehicle'),
  serviceId: uuid('Choose a service'),
  day: z.string().regex(/^\d{4}-\d{2}-\d{2}$/, 'Choose a date from the calendar'),
  time: z.string().regex(/^\d{2}:\d{2}$/, 'Choose a start time'),
});

/** W-13, W-14 and W-17: the booking's ID in the URL. */
export const bookingIdSchema = z.object({ id: uuid('Not found') });

/** US-BK-03, BR-48: W-13's Pay form. Only the billing address; the amount is the server's. */
export const paySchema = z.object({
  billingAddress: z
    .string({ message: 'Enter your billing address' })
    .trim()
    .min(1, 'Enter your billing address')
    .max(300, 'Your billing address must be 300 characters or fewer'),
});

/**
 * F/C-1 step 3: the gateway's return query (gateway/README.md). Shapes only; the payments
 * module checks the signature and asks the gateway before anything changes.
 */
export const paymentReturnSchema = z.object({
  session: z.string().regex(/^[A-Za-z0-9_-]{8,64}$/),
  status: z.enum(['succeeded', 'failed', 'cancelled', 'expired']),
  ts: z.string().regex(/^\d{1,12}$/),
  sig: z.string().regex(/^[0-9a-f]{64}$/),
});

export const BOOKING_STATUSES = [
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

/** A real calendar date written YYYY-MM-DD. */
const calendarDay = (message) =>
  z
    .string({ message })
    .regex(/^\d{4}-\d{2}-\d{2}$/, message)
    .refine((value) => {
      const date = new Date(`${value}T00:00:00Z`);
      return !Number.isNaN(date.getTime()) && date.toISOString().slice(0, 10) === value;
    }, message);

/**
 * T-98, US-GAD-01 AC1 (W-30): the booking search filters of the T-22.1 contract, all
 * optional and combined with AND. Unknown filters are refused, not dropped. The
 * registration is normalised as vehicles does (ERD 2), so "ab12 cde" finds AB12CDE.
 */
export const bookingFiltersSchema = z
  .object(
    {
      fromDay: calendarDay('Enter a valid first date').optional(),
      toDay: calendarDay('Enter a valid last date').optional(),
      status: z.enum(BOOKING_STATUSES, { message: 'Choose a booking status' }).optional(),
      technicianId: uuid('Choose a technician').optional(),
      bayNumber: z
        .number({ message: 'Choose a bay' })
        .int('Choose a bay')
        .positive('Choose a bay')
        .optional(),
      registrationNumber: z
        .string({ message: 'Enter a registration' })
        .trim()
        .transform((s) => s.toUpperCase().replace(/\s+/g, ''))
        .pipe(z.string().regex(/^[A-Z0-9]{2,8}$/, 'Enter a valid UK registration'))
        .optional(),
    },
    { message: 'Search with the filters given' },
  )
  .strict('Search only by date, status, technician, bay or registration')
  .refine((f) => !f.fromDay || !f.toDay || f.fromDay <= f.toDay, {
    message: 'The first date must be on or before the last',
    path: ['toDay'],
  });

/**
 * T-54, US-BK-07 AC1 (W-15): the filters of My bookings, each optional; an empty box means no
 * filter. The customer is never one of them: it comes from the session (SEC1).
 */
export const myBookingsSchema = z
  .object({
    status: optional(z.enum(BOOKING_STATUSES, { message: 'Choose a status from the list' })),
    fromDay: optional(calendarDay('Enter a valid first date')),
    toDay: optional(calendarDay('Enter a valid last date')),
    search: optional(
      z
        .string({ message: 'Enter a registration or service' })
        .trim()
        .max(100, 'Search with 100 characters or fewer'),
    ),
  })
  .refine((f) => !f.fromDay || !f.toDay || f.fromDay <= f.toDay, {
    message: 'The first date must be on or before the last',
    path: ['toDay'],
  });

export const adminNoteSchema = z
  .string({ message: 'Enter the customer and vehicle details' })
  .trim()
  .min(1, 'Enter the customer and vehicle details')
  .max(500, 'Use at most 500 characters');
export const adminHoldSchema = holdSchema
  .omit({ vehicleId: true })
  .extend({ adminNote: adminNoteSchema });
