// T-25, US-BK-01: the booking steps' query strings (W-11, W-12). T-39: the checkout hold (W-13). The schemas are the
// allowlist: any other parameter is dropped by validate() (NFR-SEC-02).
import { z } from 'zod';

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

/** W-13 and its Cancel: the hold's ID in the URL. */
export const holdIdSchema = z.object({ id: uuid('Not found') });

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
