// US-AUTH-07 change my password (W-20), AD-01, NFR-SEC-06, NFR-SEC-12, MS-APP-15.
// Business rules and transactions live here (CONTRIBUTING §3). The security log records
// PASSWORD_CHANGED, or REAUTH_FAILED for a wrong current password (ERD §7).
import { hash, argon2id } from 'argon2';
import * as repo from './repository.js';
import { endOldCredentials } from './password-change.js';
import { logSignInEvent, passwordMatches } from './sign-in-service.js';
import { withTransaction } from '../../shared/db.js';

export const CHANGE_PASSWORD = Object.freeze({
  CHANGED: 'CHANGED',
  WRONG_CURRENT: 'WRONG_CURRENT', // W-20 state: wrong current password
});

/**
 * US-AUTH-07 AC1: with the right current password, save the new one. In the same
 * transaction, the shared endOldCredentials (T-35.2) cancels every open reset link and
 * ends every session of this account, including this one: the route then gives this
 * browser a fresh session, so only the OTHER devices are signed out.
 * @param {string} userId From the session, never from the form.
 * @param {{ currentPassword: string, newPassword: string }} input Validated (AD-01).
 * @param {{ securityLog: { record: Function }, request: object, portal: 'APP'|'STAFF' }} deps
 * @returns {Promise<{ outcome: string }>}
 */
export async function changePassword(userId, { currentPassword, newPassword }, deps) {
  const log = (eventType) => logSignInEvent(deps, { eventType, userId, portal: deps.portal });

  const storedHash = await repo.findPasswordHashById(userId);
  if (!(await passwordMatches(storedHash, currentPassword))) {
    await log('REAUTH_FAILED');
    return { outcome: CHANGE_PASSWORD.WRONG_CURRENT };
  }

  // Hash before the transaction: Argon2id is slow and must not hold locks
  const newHash = await hash(newPassword, { type: argon2id });
  await withTransaction(async (db) => {
    await repo.setPassword(userId, newHash, db);
    await endOldCredentials(userId, { db }); // NFR-SEC-12: reset links cancelled, sessions ended
  });

  await log('PASSWORD_CHANGED');
  return { outcome: CHANGE_PASSWORD.CHANGED };
}
