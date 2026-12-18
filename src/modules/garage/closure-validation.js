// T-23.1, US-BK-17, CFG-03
// Server-side validation for garage closure management.

import { z } from 'zod';

// Keep calendar dates in YYYY-MM-DD format.
// Calendar dates must not be converted into UTC timestamps.
const day = z.iso.date().refine((value) => !value.startsWith('0000-'), 'Enter a valid date.');

// Validate a request to close a garage date.
// Additional unrecognised fields are removed by Zod.
export const closeDaySchema = z.object({
  day,

  closureReason: z
    .string()
    .trim()
    .refine((text) => !text.includes('\0'), 'Enter a valid reason.')
    .optional(),
});

// Reopening requires only the selected calendar date.
export const reopenDaySchema = z.object({
  day,
});
