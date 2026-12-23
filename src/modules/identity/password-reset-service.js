// US-AUTH-08 password reset (W-05, W-06), AD-05, AD-13, NFR-SEC-12.
// Business rules and transactions live here (CONTRIBUTING §3). No audit event: ERD §7
// does not list it. The security log records PASSWORD_CHANGED (ERD §7).
import { hash, argon2id } from 'argon2';
import * as repo from './repository.js';
import { createEmailToken, hashEmailToken } from './email-tokens.js';
import { withTransaction } from '../../shared/db.js';
import { endOldCredentials } from './password-change.js';
import { appLink, MailError, staffLink } from '../../shared/mail.js';

// Each portal completes resets only for its own accounts: a staff link cannot be used on
// the customer portal, nor a customer's on the staff portal (NFR-SEC-01).
const PORTAL_ROLES = Object.freeze({
  APP: new Set(['CUSTOMER']),
  STAFF: new Set(['TECHNICIAN', 'GARAGE_ADMIN', 'TECH_ADMIN']),
});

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
 * staff ask the tech admin (US-STF-04). Unverified customers may reset (EC-35). A new
 * link cancels any older one still open, in the same transaction (NFR-SEC-12). Nothing else
 * changes: a request does not touch a sign-in lockout (EC-34).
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
 * transaction: a sign-in lockout is cleared (EC-34), an unverified email counts as
 * verified (EC-35), every open reset link is cancelled and every session ends.
 * @param {string} token Raw token from the link.
 * @param {string} password Validated against the password policy (AD-01).
 * T-51.3: also on the staff portal, for a link the tech admin sent (US-STF-04). Each
 * portal accepts only links for its own accounts.
 * @param {{ securityLog: { record: Function }, request: object, portal?: 'APP' | 'STAFF' }} deps
 * @returns {Promise<boolean>} true if the password changed.
 */
export async function resetPassword(token, password, { securityLog, request, portal = 'APP' }) {
  // A dead link, or one for the other portal, is refused before the slow hash, so
  // guessing links cannot tie up the server.
  const role = await repo.findPasswordResetTokenRole(hashEmailToken(token));
  if (!PORTAL_ROLES[portal]?.has(role)) return false;
  // Hash before the transaction: Argon2id is slow and must not hold locks. The link is
  // checked again inside the transaction, where only one attempt can use it.
  const passwordHash = await hash(password, { type: argon2id });
  const userId = await withTransaction(async (db) => {
    const id = await repo.usePasswordResetToken(hashEmailToken(token), db);
    if (!id) return undefined;
    await repo.setPassword(id, passwordHash, db); // also clears a lockout (EC-34)
    await repo.markEmailVerified(id, db); // EC-35: only if still empty
    await endOldCredentials(id, { db }); // NFR-SEC-12
    return id;
  });
  if (!userId) return false;

  try {
    await securityLog.record({ eventType: 'PASSWORD_CHANGED', userId, portal, ...request });
  } catch (err) {
    // The password has changed; a logging failure must not hide that from the customer
    console.error('securityLog failed', { requestId: request.requestId, err: err.message });
  }
  return true;
}

function adminResetEmail(to, link) {
  return {
    to,
    subject: 'Reset your password',
    text:
      'The garage has sent you a link to set a new password for your account.\n\n' +
      'Your old password no longer works. Open this link within 30 minutes to choose a new one:\n\n' +
      `${link}\n\n` +
      'The link works once. If you did not expect this, contact the garage.',
  };
}

/**
 * T-51.3, US-STF-04 AC1: the tech admin sends a user a password-reset link. Runs in the
 * caller's transaction, which has already locked the account and decided it may get one
 * (never the super admin). The current password stops working, every session ends and any
 * older reset link is cancelled (endOldCredentials, NFR-SEC-12), and a new 30-minute link
 * is stored (AD-13), hash only. Completing it reuses resetPassword, so it clears a lockout
 * (EC-34).
 *
 * The link goes only to the account's own address (MS-APP-10), on its own portal. Call
 * `deliver` after the commit, so no email goes out for a change that rolled back.
 * @param {string} userId
 * @param {{ db: { query: Function } }} options the caller's transaction client
 * @returns {Promise<{ deliver: (deps: { sendMail: Function }) => Promise<{ sent: boolean }> }>}
 */
export async function prepareAdminPasswordReset(userId, { db }) {
  if (!db) throw new TypeError('prepareAdminPasswordReset needs a transaction client (db)');
  const user = await repo.findUserById(userId, db);
  if (user === undefined) throw new TypeError('No account has this ID');

  await repo.clearPassword(userId, db);
  await endOldCredentials(userId, { db });
  const { token, tokenHash } = createEmailToken();
  await repo.insertPasswordResetToken(userId, tokenHash, db);

  const link =
    user.role === 'CUSTOMER'
      ? appLink('/reset-password', { token })
      : staffLink('/reset-password', { token });
  return {
    async deliver({ sendMail }) {
      try {
        await sendMail(adminResetEmail(user.email, link));
        return { sent: true };
      } catch (err) {
        // Never log the address, link or body.
        if (!(err instanceof MailError)) throw err;
        console.error('Password reset email could not be sent');
        return { sent: false };
      }
    },
  };
}
