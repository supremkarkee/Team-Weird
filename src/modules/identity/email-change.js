// US-ACC-02 change my email (T-49.3). Identity owns USER.email, EMAIL_TOKEN and password
// checks, so the accounts module, which owns the flow and its pages, uses these three
// functions through identity's index.js (agreed with Tejas, 23 Dec 2026).
import * as repo from './repository.js';
import { createEmailToken, hashEmailToken } from './email-tokens.js';
import { logSignInEvent, passwordMatches } from './sign-in-service.js';
import { isUniqueViolation } from '../../shared/errors.js';

/**
 * US-ACC-02 AC3: true if `password` is the account's current password. A wrong one is
 * logged as REAUTH_FAILED, as change password does. Like EC-40, it does not count toward
 * the AD-02 lockout.
 * @param {string} userId From the session, never from the form.
 * @param {string} password
 * @param {{ securityLog: { record: Function }, request: object }} deps
 * @returns {Promise<boolean>}
 */
export async function checkCurrentPassword(userId, password, { securityLog, request }) {
  const storedHash = await repo.findPasswordHashById(userId);
  if (await passwordMatches(storedHash, password)) return true;
  await logSignInEvent(
    { securityLog, request },
    { eventType: 'REAUTH_FAILED', userId, portal: 'APP' },
  );
  return false;
}

/**
 * US-ACC-02 AC2: true if an account already signs in with this email (lower case).
 * @param {string} email
 * @param {{ db?: { query: Function } }} [options]
 */
export async function isEmailInUse(email, { db } = {}) {
  return Boolean(await repo.findUserByEmail(email, db));
}

/**
 * US-ACC-02 AC1, EC-45: cancel any open email-change link, then store a new one holding
 * the new address (ERD §1, 24 hours). Run it in the caller's transaction.
 * @param {string} userId
 * @param {string} newEmail Validated, lower case.
 * @param {{ db: { query: Function } }} options
 * @returns {Promise<string>} The raw token, for the email only. Only its hash is stored.
 */
export async function createEmailChangeToken(userId, newEmail, { db }) {
  const { token, tokenHash } = createEmailToken();
  await repo.cancelOpenEmailChangeTokens(userId, db);
  await repo.insertEmailChangeToken(userId, tokenHash, newEmail, db);
  return token;
}

/**
 * US-ACC-02 AC1: a valid, unused, in-date link copies pending_email into USER.email and is
 * used up. Run it in the caller's transaction. If the link is no good, or another account
 * took the address meanwhile (the unique constraint decides, EC-45), nothing changes.
 * @param {string} token Raw token from the link.
 * @param {{ db: { query: Function } }} options
 * @returns {Promise<{ userId: string, oldEmail: string, newEmail: string } | undefined>}
 */
export async function confirmEmailChange(token, { db }) {
  // A savepoint, so a taken address undoes this step and leaves the caller's transaction usable
  await db.query('SAVEPOINT email_change');
  try {
    const link = await repo.useEmailChangeToken(hashEmailToken(token), db);
    if (!link) {
      await db.query('RELEASE SAVEPOINT email_change');
      return undefined;
    }
    const oldEmail = await repo.lockEmail(link.userId, db);
    await repo.updateEmail(link.userId, link.newEmail, db);
    await db.query('RELEASE SAVEPOINT email_change');
    return { userId: link.userId, oldEmail, newEmail: link.newEmail };
  } catch (err) {
    if (!isUniqueViolation(err, 'app_user_email_uq')) throw err;
    await db.query('ROLLBACK TO SAVEPOINT email_change'); // the link stays as it was
    return undefined;
  }
}
