// US-ACC-01, W-18, ERD §2. The schema is the allowlist: any other field in the form
// (an ID, an email, a role, _csrf...) is dropped by validate() (US-ACC-01 AC3, NFR-SEC-02).
// Each rule is a copy of an existing one, kept exactly the same; change both together.
import { z } from 'zod';
import { EMAIL_PATTERN, optional, toUkE164 } from '../../shared/validate.js';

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

// US-ACC-02, W-19: the new email and the current password, nothing else.
export const emailChangeSchema = z.object({
  // Copied from identity/validation.js (email): trimmed and lower-cased, like sign-up (EC-45)
  newEmail: z
    .string({ message: 'Enter your email address' })
    .trim()
    .toLowerCase()
    .pipe(
      z
        .string()
        .max(254, 'Enter a valid email address')
        .regex(EMAIL_PATTERN, 'Enter a valid email address'),
    ),
  // Copied from identity/validation.js (signInSchema.password): checked, never trimmed
  currentPassword: z
    .string({ message: 'Enter your current password' })
    .min(1, 'Enter your current password')
    .max(1024, 'Enter your current password'),
});

// Copied from identity/validation.js (isToken): 32 random bytes as base64url
const TOKEN = /^[A-Za-z0-9_-]{43}$/;

/** True if the value is shaped like a link token from our emails. */
export function isToken(value) {
  return typeof value === 'string' && TOKEN.test(value);
}

// US-ACC-03, W-21: only the password. It is never trimmed (it must match exactly).
export const deleteAccountSchema = z.object({
  password: z.string({ message: 'Enter your password' }).min(1, 'Enter your password'),
});
