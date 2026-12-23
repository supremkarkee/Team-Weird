// NFR-SEC-12, US-AUTH-08 AC2: what must happen whenever a password changes. Shared by
// password reset (T-35.2) and change password (T-36, US-AUTH-07), so neither can forget a step.
import { revokeAllSessionsForUser } from '../../shared/session-store.js';
import * as repo from './repository.js';

/**
 * After a new password is saved: cancel every open reset link and email-change link
 * (EC-45, MS-APP-15) and end every session. Run it in the same transaction as the
 * password change.
 * @param {string} userId
 * @param {{ db: { query: Function } }} options The caller's transaction client.
 */
export async function endOldCredentials(userId, { db }) {
  await repo.cancelOpenPasswordResetTokens(userId, db);
  await repo.cancelOpenEmailChangeTokens(userId, db);
  await revokeAllSessionsForUser(userId, { db });
}
