// T-72.4: W-42 Payments monitor query (US-STF-06, EC-51). GET only, and the page number is
// the only thing it takes. strictObject: an unknown or repeated key is a 400 (NFR-SEC-02).
import { z } from 'zod';
import { optional } from '../../shared/validate.js';

export const paymentsMonitorSchema = z.strictObject(
  {
    // Page 1 is the newest 50. Capped at 9999 so the offset stays small.
    page: optional(
      z
        .string({ message: 'Choose a page' })
        .regex(/^[1-9]\d{0,3}$/, 'Choose a page')
        .transform(Number),
    ),
  },
  'Use only the page number',
);
