// T-23.1, US-BK-17, W-36
// Server-side validation for garage operating days and hours.

import { z } from 'zod';

// CFG-02: ISO weekdays are numbered from Monday (1) to Sunday (7).
// HTML checkboxes submit a string for one selected day and an
// array of strings when multiple days are selected.
const operatingWeekdaysSchema = z.preprocess(
  (value) => {
    if (value === undefined) {
      return [];
    }

    return Array.isArray(value) ? value : [value];
  },
  z
    .array(z.string())
    .min(1, 'Select at least one operating day.')
    .max(7, 'Select no more than seven operating days.')
    .refine((days) => days.every((day) => /^[1-7]$/.test(day)), 'Select valid operating days.')
    .refine(
      (days) => new Set(days).size === days.length,
      'Operating days must not contain duplicates.',
    )
    .transform((days) => days.map(Number).sort((a, b) => a - b)),
);

// CFG-04, CFG-05, CFG-06 and EC-30:
// Times must use the 24-hour HH:mm format and fall on the hour.
const operatingTimeSchema = z
  .string()
  .regex(/^(?:[01][0-9]|2[0-3]):00$/, 'Enter a valid time on the hour, such as 09:00.');

// US-BK-17: Only the permitted operating schedule fields are accepted.
// Unknown form fields are removed by the Zod object schema.
export const operatingHoursSchema = z
  .object({
    operatingWeekdays: operatingWeekdaysSchema,
    openingTime: operatingTimeSchema,
    closingTime: operatingTimeSchema,
  })
  .refine(
    ({ openingTime, closingTime }) => {
      const openingHour = Number(openingTime.slice(0, 2));
      const closingHour = Number(closingTime.slice(0, 2));

      return closingHour - openingHour >= 1;
    },
    {
      message: 'Closing time must be at least one hour after opening time.',
      path: ['closingTime'],
    },
  );
