// US-AUTH-08 password reset (W-05, W-06), AD-05, AD-13, NFR-SEC-12.
// Business rules and transactions live here (CONTRIBUTING §3). No audit event: ERD §7
// does not list it. The security log records PASSWORD_CHANGED (ERD §7).
import { hash, argon2id } from 'argon2';
import * as repo from './repository.js';
import { createEmailToken, hashEmailToken } from './email-tokens.js';
import { withTransaction } from '../../shared/db.js';
import { endOldCredentials } from './password-change.js';
import { appLink, MailError } from '../../shared/mail.js';

function resetEmail(to, token) {
  return {
    to,
    subject: 'Reset your password',
    text:
      'Someone asked to reset the password for your garage account.\n\n' +
      'Open this link within 30 minutes to choose a new password:\n\n' +
      `${appLink('/reset-password', { token })}\n\n` +
      'The link works once. If you did not ask for this, you can ignore this email. ' +
      'Your password has not changed.',
  };
}

/**
 * US-AUTH-08 AC1. The caller shows the same confirmation whatever happens here, so
 * nobody can tell whether an email has an account. Only active customers get a link:
 * staff ask the tech admin (US-STF-04). Unverified customers may reset (EC-33). A new
 * link cancels any older one still open, in the same transaction (EC-31). Nothing else
 * changes: a request does not touch a sign-in lockout (EC-32).
 * @param {string} email Validated, lower case.
 * @param {{ sendMail: Function }} deps
 */
export async function requestPasswordReset(email, { sendMail }) {
  const user = await repo.findUserByEmail(email);
  if (!user || user.role !== 'CUSTOMER' || user.status !== 'ACTIVE') return;
  const { token, tokenHash } = createEmailToken();
  await withTransaction(async (db) => {
    await repo.cancelOpenPasswordResetTokens(user.id, db);
    await repo.insertPasswordResetToken(user.id, tokenHash, db);
  });
  try {
    await sendMail(resetEmail(email, token));
  } catch (err) {
    // A mail failure must not change what the visitor sees. Never log the address or body.
    if (!(err instanceof MailError)) throw err;
    console.error('Password reset email could not be sent');
  }
}

/**
 * US-AUTH-08 AC2, MS-APP-15: a valid link sets the new password once. In the same
 * transaction: a sign-in lockout is cleared (EC-32), an unverified email counts as
 * verified (EC-33), every open reset link is cancelled and every session ends.
 * @param {string} token Raw token from the link.
 * @param {string} password Validated against the password policy (AD-01).
 * @param {{ securityLog: { record: Function }, request: object }} deps
 * @returns {Promise<boolean>} true if the password changed.
 */
export async function resetPassword(token, password, { securityLog, request }) {
  // A dead link is refused before the slow hash, so guessing links cannot tie up the server.
  if (!(await repo.isPasswordResetTokenUsable(hashEmailToken(token)))) return false;
  // Hash before the transaction: Argon2id is slow and must not hold locks. The link is
  // checked again inside the transaction, where only one attempt can use it.
  const passwordHash = await hash(password, { type: argon2id });
  const userId = await withTransaction(async (db) => {
    const id = await repo.usePasswordResetToken(hashEmailToken(token), db);
    if (!id) return undefined;
    await repo.updatePasswordHash(id, passwordHash, db);
    await repo.clearFailedSignIns(id, db); // EC-32
    await repo.markEmailVerified(id, db); // EC-33: only if still empty
    await endOldCredentials(id, { db }); // NFR-SEC-12
    return id;
  });
  if (!userId) return false;

  try {
    await securityLog.record({ eventType: 'PASSWORD_CHANGED', userId, portal: 'APP', ...request });
  } catch (err) {
    // The password has changed; a logging failure must not hide that from the customer
    console.error('securityLog failed', { requestId: request.requestId, err: err.message });
  }
  return true;
}
