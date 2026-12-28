// T-72.4: W-42 Payments monitor query (US-STF-06, EC-51). GET only, and the page number is
// the only thing it takes. strictObject: an unknown or repeated key is a 400 (NFR-SEC-02).
import { z } from 'zod';
import { optional } from '../../shared/validate.js';

/** The last page W-42 accepts, so the offset stays small. Page 1 is the newest 50. */
export const MAX_PAGE = 9999;

export const paymentsMonitorSchema = z.strictObject(
  {
    // 1 to MAX_PAGE: up to four digits, no leading zero
    page: optional(
      z
        .string({ message: 'Choose a page' })
        .regex(/^[1-9]\d{0,3}$/, 'Choose a page')
        .transform(Number)
        .pipe(z.int().max(MAX_PAGE, 'Choose a page')),
    ),
  },
  'Use only the page number',
);
