// US-AUTH-01, ERD §1–2. The schemas are the allowlist: any other field in the
// form (role, id, status, _csrf...) is dropped by validate() (US-AUTH-01 AC5).
import { z } from 'zod';
import { isCommonPassword } from './common-passwords.js';

const EMAIL = /^[^\s@<>()[\]\\,;:"]+@[^\s@<>()[\]\\,;:"]+\.[^\s@<>()[\]\\,;:"]+$/;
const TOKEN = /^[A-Za-z0-9_-]{43}$/; // 32 random bytes as base64url

// Emails are compared and stored in lower case, so one address is one account.
const email = z
  .string({ message: 'Enter your email address' })
  .trim()
  .toLowerCase()
  .pipe(
    z.string().max(254, 'Enter a valid email address').regex(EMAIL, 'Enter a valid email address'),
  );

/** ERD §2: UK numbers stored as E.164, e.g. "07700 900123" -> "+447700900123". */
function toUkE164(value) {
  const digits = value.replace(/[\s().-]/g, '');
  if (/^0\d{10}$/.test(digits)) return `+44${digits.slice(1)}`;
  if (/^\+44[1-9]\d{9}$/.test(digits)) return digits;
  if (/^0044[1-9]\d{9}$/.test(digits)) return `+${digits.slice(2)}`;
  return null;
}

export const registrationSchema = z.object({
  fullName: z
    .string({ message: 'Enter your full name' })
    .trim()
    .min(2, 'Enter your full name (2 to 100 characters)')
    .max(100, 'Enter your full name (2 to 100 characters)'),
  email,
  phoneNumber: z
    .string({ message: 'Enter a UK phone number' })
    .transform(toUkE164)
    .pipe(z.string({ message: 'Enter a UK phone number, like 07700 900123' })),
  // AD-01: at least 12 characters and not a common password. Not trimmed.
  password: z
    .string({ message: 'Enter a password' })
    .min(12, 'Your password must be at least 12 characters')
    .refine((value) => !isCommonPassword(value), {
      message: 'This password is too common. Choose a different one',
    }),
});

export const resendSchema = z.object({ email });

// US-AUTH-02: only email and password; the password is checked, never validated for
// strength here (old passwords must still work), and never trimmed.
export const signInSchema = z.object({
  email,
  password: z
    .string({ message: 'Enter your password' })
    .min(1, 'Enter your password')
    .max(1024, 'Enter your password'),
});

/** True if the value is shaped like a verification token from our emails. */
export function isToken(value) {
  return typeof value === 'string' && TOKEN.test(value);
}
