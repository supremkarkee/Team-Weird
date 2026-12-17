// T-23.1, US-BK-17, CFG-08
// Server-side validation for garage bay management.

import { z } from 'zod';

// Accept positive integer bay numbers submitted by HTML forms.
// Restrict values to the PostgreSQL integer range.
const bayNumber = z
  .union([z.string().regex(/^[1-9]\d*$/), z.number().int().positive()])
  .transform(Number)
  .pipe(z.number().int().positive().max(2147483647));

// Only the bay number may be supplied by the administrator.
// Additional submitted fields are removed.
export const baySchema = z.object({
  bayNumber,
});
