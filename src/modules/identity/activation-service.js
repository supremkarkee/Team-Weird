// US-AUTH-04 staff activation (W-24), AD-01, AD-03, AD-13, NFR-SEC-12.
// New staff set their own password from an emailed link, so nobody else ever knows it.
// The link is random, valid 72 hours, single-use and stored only as a hash.
import { hash, argon2id } from 'argon2';
import * as repo from './repository.js';
import { createEmailToken, hashEmailToken } from './email-tokens.js';
import { CODE_SIGN_IN_ROLES } from './staff-sign-in-service.js';
import { logSignInEvent } from './sign-in-service.js';
import { withTransaction } from '../../shared/db.js';
import { MailError, staffLink } from '../../shared/mail.js';

export const ACTIVATION = Object.freeze({
  ACTIVATED: 'ACTIVATED',
  LINK_INVALID: 'LINK_INVALID', // unknown, used, expired, replaced, or the account cannot use it
});

// The same staff who sign in with password and emailed code (T-33.2). The super admin
// is set up differently (break glass, US-SA-01), and SUPPORT is reserved.
const canActivate = (user) =>
  user !== undefined && CODE_SIGN_IN_ROLES.has(user.role) && user.status === 'ACTIVE';

function activationEmail(to, token) {
  return {
    to,
    subject: 'Activate your staff account',
    text:
      'A staff account has been created for you at the garage.\n\n' +
      'Open this link within 72 hours to set your password:\n\n' +
      `${staffLink('/activate', { token })}\n\n` +
      'The link works once. After that you sign in with your password and a code we email you.\n\n' +
      'If you were not expecting this, tell the tech admin.',
  };
}

/**
 * US-AUTH-04: email a new activation link to a staff member. A new link cancels any
 * open one. T-51.3 calls this when the tech admin creates the account.
 * @param {string} userId
 * @param {{ sendMail: Function }} deps
 * @returns {Promise<{ sent: boolean }>} sent is false if the email could not be sent,
 *   so the caller can tell the tech admin to try again. The link and address are never logged.
 */
export async function sendStaffActivation(userId, { sendMail }) {
  const user = await repo.findUserById(userId);
  if (!canActivate(user)) {
    throw new TypeError('Only an active technician, garage admin or tech admin can be activated');
  }
  const { token, tokenHash } = createEmailToken();
  await withTransaction((db) => repo.replaceActivationToken(userId, tokenHash, db));
  try {
    await sendMail(activationEmail(user.email, token));
    return { sent: true };
  } catch (err) {
    if (!(err instanceof MailError)) throw err;
    console.error('Staff activation email could not be sent');
    return { sent: false };
  }
}

/** W-24: true if the link can still be used. Opening the page does not use it up. */
export async function activationLinkIsOpen(token) {
  return canActivate(await repo.findOpenActivation(hashEmailToken(token)));
}

/**
 * US-AUTH-04 AC1, AC2: set the password and use up the link, in one transaction.
 * @param {{ token: string, password: string }} input token shape-checked; password validated (AD-01).
 * @param {{ securityLog: { record: Function }, request: object }} deps
 * @returns {Promise<{ outcome: string }>}
 */
export async function activateStaffAccount({ token, password }, deps) {
  const tokenHash = hashEmailToken(token);
  const passwordHash = await hash(password, { type: argon2id });

  const userId = await withTransaction(async (db) => {
    const owner = await repo.findOpenActivation(tokenHash, db);
    if (!canActivate(owner)) return undefined;
    const usedBy = await repo.useActivationToken(tokenHash, db);
    if (usedBy === undefined) return undefined; // used by a request a moment earlier
    await repo.setPassword(usedBy, passwordHash, db);
    await repo.cancelOpenActivationTokens(usedBy, db);
    return usedBy;
  });

  if (userId === undefined) return { outcome: ACTIVATION.LINK_INVALID };
  await logSignInEvent(deps, { eventType: 'PASSWORD_CHANGED', userId, portal: 'STAFF' });
  return { outcome: ACTIVATION.ACTIVATED };
}
