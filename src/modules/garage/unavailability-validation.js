import { z } from 'zod';

const london = new Intl.DateTimeFormat('sv-SE', {
  timeZone: 'Europe/London',
  dateStyle: 'short',
  timeStyle: 'short',
});

// A datetime-local control has no offset. Round-trip both UK offsets so a
// skipped or repeated clock-change minute is never silently misinterpreted.
const instant = z.iso.datetime({ local: true, precision: -1 }).transform((value, ctx) => {
  const matches = ['+00:00', '+01:00']
    .map((offset) => value + offset)
    .filter(
      (candidate) =>
        Number.isFinite(Date.parse(candidate)) &&
        london.format(new Date(candidate)).replace(' ', 'T') === value,
    );
  if (matches.length === 1) return matches[0];
  ctx.addIssue({
    code: 'custom',
    message: 'Choose an unambiguous London time outside the clock change.',
  });
  return z.NEVER;
});

export const categories = ['LEAVE', 'TRAINING', 'OTHER'];
export const unavailabilitySchema = z
  .object({
    technicianId: z.uuid('Choose a technician.').toLowerCase(),
    startAt: instant,
    endAt: instant,
    category: z.enum(categories, 'Choose Leave, Training or Other.'),
  })
  .refine((input) => Date.parse(input.startAt) < Date.parse(input.endAt), {
    path: ['endAt'],
    message: 'End must be after start.',
  });
