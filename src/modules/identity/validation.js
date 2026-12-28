// US-AUTH-01, ERD §1–2. The schemas are the allowlist: any other field in the
// form (role, id, status, _csrf...) is dropped by validate() (US-AUTH-01 AC5).
import { z } from 'zod';
import { normaliseRecoveryCode } from './break-glass.js';
import { isCommonPassword } from './common-passwords.js';
import { EMAIL_PATTERN, toUkE164 } from '../../shared/validate.js';

const TOKEN = /^[A-Za-z0-9_-]{43}$/; // 32 random bytes as base64url

// Emails are compared and stored in lower case, so one address is one account.
const email = z
  .string({ message: 'Enter your email address' })
  .trim()
  .toLowerCase()
  .pipe(
    z
      .string()
      .max(254, 'Enter a valid email address')
      .regex(EMAIL_PATTERN, 'Enter a valid email address'),
  );

// AD-01: at least 12 characters and not a common password. Not trimmed.
// Shared by registration (US-AUTH-01), staff activation (US-AUTH-04) and password reset (US-AUTH-08).
const newPassword = z
  .string({ message: 'Enter a password' })
  .min(12, 'Your password must be at least 12 characters')
  .refine((value) => !isCommonPassword(value), {
    message: 'This password is too common. Choose a different one',
  });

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
  password: newPassword,
});

export const resendSchema = z.object({ email });

// US-AUTH-04 (W-24): the new staff member's own password, same rule as registration (AD-01)
export const activationSchema = z.object({ password: newPassword });

// US-AUTH-02: only email and password; the password is checked, never validated for
// strength here (old passwords must still work), and never trimmed.
export const signInSchema = z.object({
  email,
  password: z
    .string({ message: 'Enter your password' })
    .min(1, 'Enter your password')
    .max(1024, 'Enter your password'),
});

// US-AUTH-03 (W-23): the 6-digit code from the email. Spaces are ignored ("123 456").
export const signInCodeSchema = z.object({
  code: z
    .string({ message: 'Enter the 6-digit code from the email' })
    .transform((value) => value.replace(/\s+/g, ''))
    .pipe(z.string().regex(/^\d{6}$/, 'Enter the 6-digit code from the email')),
});

// T-73.4, US-SA-01 (W-43 step 3): the offline recovery code. Never refused here: a missing or
// malformed code becomes undefined and counts as a wrong one in break-glass.js (AC2), so
// every failure gets the same generic answer and counts toward lockout.
export const recoveryCodeSchema = z.object({
  recoveryCode: z.unknown().transform(normaliseRecoveryCode),
});

// US-AUTH-08: W-05 asks only for the email; W-06 only for the new password.
export const forgotPasswordSchema = z.object({ email });
export const resetPasswordSchema = z.object({ password: newPassword });

// US-AUTH-07 (W-20): the current password is only checked, never validated for strength
// (old passwords must still work) and never trimmed; the new one meets AD-01.
export const changePasswordSchema = z.object({
  currentPassword: z
    .string({ message: 'Enter your current password' })
    .min(1, 'Enter your current password')
    .max(1024, 'Enter your current password'),
  newPassword,
});

/** True if the value is shaped like a verification token from our emails. */
export function isToken(value) {
  return typeof value === 'string' && TOKEN.test(value);
}
