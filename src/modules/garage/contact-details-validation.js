// T-23.2, US-PUB-01, BR-25, W-36, ERD §3 (change log, 17 Dec 2026)
// The garage's contact details, edited on W-36 and shown on W-01.
import { z } from 'zod';

import { EMAIL_PATTERN, toUkE164 } from '../../shared/validate.js';

// Line breaks are allowed in an address; other control characters are not.
const CONTROL_CHARACTERS = /[\u0000-\u0009\u000b-\u001f\u007f]/;

// All three are required. Unknown fields are stripped by validate() (NFR-SEC-02),
// so the form cannot set updated_by or any other column.
export const contactDetailsSchema = z.object({
  contactPhone: z
    .string({ message: 'Enter the garage phone number.' })
    .transform(toUkE164)
    .pipe(z.string({ message: 'Enter a UK phone number, like 01632 960123.' })),

  contactEmail: z
    .string({ message: 'Enter the garage email address.' })
    .trim()
    .toLowerCase()
    .pipe(
      z
        .string()
        .min(1, 'Enter the garage email address.')
        .max(254, 'Enter a valid email address.')
        .regex(EMAIL_PATTERN, 'Enter a valid email address.'),
    ),

  contactAddress: z
    .string({ message: 'Enter the garage address.' })
    .transform((value) => value.replace(/\r\n?/g, '\n').trim())
    .pipe(
      z
        .string()
        .min(1, 'Enter the garage address.')
        .max(300, 'The address must be 300 characters or fewer.')
        .refine((value) => !CONTROL_CHARACTERS.test(value), 'Enter a valid address.'),
    ),
});
