// US-ACC-01, W-18, ERD §2. The schema is the allowlist: any other field in the form
// (an ID, an email, a role, _csrf...) is dropped by validate() (US-ACC-01 AC3, NFR-SEC-02).
// Each rule is a copy of an existing one, kept exactly the same; change both together.
import { z } from 'zod';
import { optional, toUkE164 } from '../../shared/validate.js';

export const profileSchema = z.object({
  // Copied from identity/validation.js (registrationSchema.fullName): 2 to 100, trimmed
  fullName: z
    .string({ message: 'Enter your full name' })
    .trim()
    .min(2, 'Enter your full name (2 to 100 characters)')
    .max(100, 'Enter your full name (2 to 100 characters)'),
  // Copied from identity/validation.js (registrationSchema.phoneNumber): stored as UK E.164
  phoneNumber: z
    .string({ message: 'Enter a UK phone number' })
    .transform(toUkE164)
    .pipe(z.string({ message: 'Enter a UK phone number, like 07700 900123' })),
  // Copied from bookings/validation.js (paySchema.billingAddress): 1 to 300, trimmed.
  // EC-44: optional here; an empty box is saved as NULL, so checkout still asks (BR-48).
  billingAddress: optional(
    z
      .string({ message: 'Enter your billing address' })
      .trim()
      .min(1, 'Enter your billing address')
      .max(300, 'Your billing address must be 300 characters or fewer'),
  ),
});

// US-ACC-03, W-21: only the password. It is never trimmed (it must match exactly).
export const deleteAccountSchema = z.object({
  password: z.string({ message: 'Enter your password' }).min(1, 'Enter your password'),
});
