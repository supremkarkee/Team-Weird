// US-AUTH-01 registration and email verification (W-02, W-03).
// Business rules and transactions live here (CONTRIBUTING §3). No audit event:
// ERD §7 does not list customer registration. No security event type exists for it.
import { hash, argon2id } from 'argon2';
import * as repo from './repository.js';
import { createEmailToken, hashEmailToken } from './email-tokens.js';
import { withTransaction } from '../../shared/db.js';
import { isUniqueViolation } from '../../shared/errors.js';
import { appLink, MailError } from '../../shared/mail.js';

function verificationEmail(to, token) {
  return {
    to,
    subject: 'Verify your email address',
    text:
      'Thanks for registering with the garage.\n\n' +
      'Open this link within 24 hours to verify your email address:\n\n' +
      `${appLink('/verify-email', { token })}\n\n` +
      'If you did not register, you can ignore this email.',
  };
}

function accountExistsEmail(to) {
  return {
    to,
    subject: 'You already have an account',
    text:
      'Someone tried to register with this email address, but it already has an account.\n\n' +
      `If it was you, sign in here instead:\n\n${appLink('/login')}\n\n` +
      'If it was not you, you can ignore this email. Your account has not changed.',
  };
}

/**
 * Send without letting a mail failure change what the visitor sees: the page
 * stays the same whether or not the email went (US-AUTH-01 AC4). The address
 * and body are never logged.
 */
async function sendQuietly(sendMail, email) {
  try {
    await sendMail(email);
  } catch (err) {
    if (!(err instanceof MailError)) throw err;
    console.error('Registration email could not be sent');
  }
}

/**
 * US-AUTH-01 AC1, AC4, AC5. The caller shows the same "check your email" page
 * whatever happens here, so nobody can tell whether an email is registered.
 * @param {{ fullName: string, email: string, phoneNumber: string, password: string }} input Validated.
 * @param {{ sendMail: Function }} deps
 */
export async function register(input, { sendMail }) {
  // Hash first, for new and existing emails alike, so both take about as long.
  const passwordHash = await hash(input.password, { type: argon2id });

  if (await repo.findUserByEmail(input.email)) {
    await sendQuietly(sendMail, accountExistsEmail(input.email)); // AC4
    return;
  }

  const { token, tokenHash } = createEmailToken();
  try {
    await withTransaction(async (db) => {
      const userId = await repo.insertCustomer({ ...input, passwordHash }, db);
      await repo.insertVerificationToken(userId, tokenHash, db);
    });
  } catch (err) {
    // Two registrations for one email at the same moment: the second is "existing".
    if (isUniqueViolation(err, 'app_user_email_uq')) {
      await sendQuietly(sendMail, accountExistsEmail(input.email));
      return;
    }
    throw err;
  }
  await sendQuietly(sendMail, verificationEmail(input.email, token)); // AC1
}

/**
 * US-AUTH-01 AC2, AC6: a valid link verifies the email once; a used, expired or
 * unknown link does nothing.
 * @param {string} token Raw token from the link.
 * @returns {Promise<boolean>} true if the email is now verified.
 */
export async function verifyEmail(token) {
  return withTransaction(async (db) => {
    const userId = await repo.useVerificationToken(hashEmailToken(token), db);
    if (!userId) return false;
    await repo.markEmailVerified(userId, db);
    return true;
  });
}

/**
 * W-03 "Resend link": a new link for an unverified customer; old links stop
 * working. Nothing happens for other addresses, and the caller shows the same
 * page either way.
 * @param {string} email Validated, lower case.
 * @param {{ sendMail: Function }} deps
 */
export async function resendVerification(email, { sendMail }) {
  const user = await repo.findUserByEmail(email);
  if (!user || user.role !== 'CUSTOMER' || user.status !== 'ACTIVE' || user.emailVerifiedAt) {
    return;
  }
  const { token, tokenHash } = createEmailToken();
  await withTransaction(async (db) => {
    await repo.cancelOpenVerificationTokens(user.id, db);
    await repo.insertVerificationToken(user.id, tokenHash, db);
  });
  await sendQuietly(sendMail, verificationEmail(email, token));
}
