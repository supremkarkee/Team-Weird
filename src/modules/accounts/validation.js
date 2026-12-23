// US-ACC-01, W-18, ERD §2. The schema is the allowlist: any other field in the form
// (an ID, an email, a role, _csrf...) is dropped by validate() (US-ACC-01 AC3, NFR-SEC-02).
// The name and phone rules match registration (US-AUTH-01) and the billing address rule
// matches checkout (BR-48).
import { z } from 'zod';
import { optional, toUkE164 } from '../../shared/validate.js';

export const profileSchema = z.object({
  fullName: z
    .string({ message: 'Enter your full name' })
    .trim()
    .min(2, 'Enter your full name (2 to 100 characters)')
    .max(100, 'Enter your full name (2 to 100 characters)'),
  phoneNumber: z
    .string({ message: 'Enter a UK phone number' })
    .transform(toUkE164)
    .pipe(z.string({ message: 'Enter a UK phone number, like 07700 900123' })),
  // ERD §2: null until a checkout saves one. Left empty here, the profile has none.
  billingAddress: optional(
    z.string().trim().max(300, 'Your billing address must be 300 characters or fewer'),
  ),
});
