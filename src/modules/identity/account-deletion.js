// T-50.3 (US-ACC-03): identity's part of deleting a customer account. The accounts module
// runs the deletion and calls these through index.js; identity keeps ownership of
// passwords, USER rows, email links and sessions (CONTRIBUTING §3).
import { revokeAllSessionsForUser } from '../../shared/session-store.js';
import * as repo from './repository.js';
import { logSignInEvent, passwordMatches } from './sign-in-service.js';

/**
 * Re-check the signed-in user's current password before a sensitive change (US-ACC-03
 * AC2 and AC4). A wrong password is logged as REAUTH_FAILED (ERD §7). As for change
 * password (EC-40), it does not count toward the sign-in lockout: the user is signed in.
 * @param {string} userId from the session, never from a form
 * @param {string} password as typed; never trimmed or logged
 * @param {{ securityLog: { record: Function }, request?: object, portal?: 'APP'|'STAFF' }} deps
 * @returns {Promise<boolean>} true only for the right password
 */
export async function checkCurrentPassword(userId, password, deps) {
  const { securityLog, request = {}, portal = 'APP' } = deps;
  const storedHash = await repo.findPasswordHashById(userId);
  if (await passwordMatches(storedHash, password)) return true;
  await logSignInEvent({ securityLog, request }, { eventType: 'REAUTH_FAILED', userId, portal });
  return false;
}

/**
 * Lock the customer's USER row for the deletion transaction and return its role and
 * status, or undefined if there is no such user.
 * @param {string} userId
 * @param {{ db: { query: Function } }} options the caller's transaction client
 */
export async function lockUserForDeletion(userId, { db }) {
  const { rows } = await db.query('SELECT role, status FROM app_user WHERE id = $1 FOR UPDATE', [
    userId,
  ]);
  return rows[0];
}

/**
 * US-ACC-03 AC2, ERD §1 and §2: anonymise the customer's USER row, inside the caller's
 * transaction. The email is replaced with a placeholder that leads nowhere (it stays
 * unique, and the real address can register again), the password is removed, the
 * status becomes DELETED, every open email link is cancelled (and a pending new email
 * address forgotten), and every session ends. Security and audit events keep the user
 * ID, which no longer leads to a name (ERD §7).
 * @param {string} userId
 * @param {{ db: { query: Function } }} options the caller's transaction client
 * @returns {Promise<boolean>} false if it was not an active customer (nothing changed)
 */
export async function anonymiseCustomerUser(userId, { db }) {
  const { rowCount } = await db.query(
    `UPDATE app_user
     SET email = 'deleted-' || id || '@deleted.invalid', password_hash = NULL,
         status = 'DELETED', email_verified_at = NULL, failed_login_count = 0,
         locked_until = NULL
     WHERE id = $1 AND role = 'CUSTOMER' AND status = 'ACTIVE'`,
    [userId],
  );
  if (rowCount !== 1) return false;
  await db.query(
    `UPDATE email_token SET used_at = COALESCE(used_at, now()), pending_email = NULL
     WHERE user_id = $1 AND (used_at IS NULL OR pending_email IS NOT NULL)`,
    [userId],
  );
  await revokeAllSessionsForUser(userId, { db });
  return true;
}
