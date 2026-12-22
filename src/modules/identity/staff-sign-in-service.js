// US-AUTH-03 staff sign-in with an emailed code (W-22, W-23), NFR-SEC-07, AD-02, AD-13.
// Business rules live here (CONTRIBUTING §3). Every outcome is written to the security
// log (ERD §7) for the STAFF portal: LOGIN_FAILED, MFA_FAILED, LOCKOUT, LOGIN_SUCCESS.
import * as repo from './repository.js';
import { createSignInCode, signInCodeMatches } from './email-tokens.js';
import { logSignInEvent, passwordMatches } from './sign-in-service.js';
import { withTransaction } from '../../shared/db.js';
import { MailError } from '../../shared/mail.js';

// Staff who sign in with password + emailed code. The super admin is left out on
// purpose: US-SA-01 adds the offline recovery code as a third factor (break glass,
// T-73.4), so password + code alone must not open that account. SUPPORT is reserved.
export const CODE_SIGN_IN_ROLES = new Set(['TECHNICIAN', 'GARAGE_ADMIN', 'TECH_ADMIN']);

export const STAFF_SIGN_IN = Object.freeze({
  CODE_SENT: 'CODE_SENT', // password right: a code is on its way
  SIGNED_IN: 'SIGNED_IN', // code right: the session starts
  INVALID: 'INVALID', // the one generic outcome for any wrong detail (AC3, AC4)
  LOCKED: 'LOCKED', // AD-02
  WRONG_CODE: 'WRONG_CODE', // AC2
  EXPIRED_CODE: 'EXPIRED_CODE', // AC2: expired, used or replaced
});

function signInCodeEmail(to, code) {
  return {
    to,
    subject: 'Your staff sign-in code',
    text:
      `Your sign-in code is ${code}\n\n` +
      'It expires in 10 minutes and can be used once.\n\n' +
      'If you did not just try to sign in to the staff portal, tell the tech admin, ' +
      'because someone may know your password.',
  };
}

const usable = (user) =>
  user !== undefined && CODE_SIGN_IN_ROLES.has(user.role) && user.status === 'ACTIVE';

/**
 * Create a new code (cancelling any open one) and email it. A mail failure is not shown
 * to the visitor differently: they can press Resend. The code and address are never logged.
 */
async function sendNewCode(user, { sendMail }) {
  const { code, codeHash } = await createSignInCode();
  await withTransaction((db) => repo.replaceSignInCode(user.id, codeHash, db));
  try {
    await sendMail(signInCodeEmail(user.email, code));
  } catch (err) {
    if (!(err instanceof MailError)) throw err;
    console.error('Staff sign-in code email could not be sent');
  }
}

/**
 * W-22: the password step. The right password does not start a session: it sends a code.
 * The run of failures is NOT reset here, only once the code is accepted, so re-entering
 * the password cannot buy more code guesses (MS-APP-13).
 * @param {{ email: string, password: string }} input Validated; email in lower case.
 * @param {{ securityLog: { record: Function }, sendMail: Function, request: object }} deps
 * @returns {Promise<{ outcome: string, userId?: string }>}
 */
export async function startStaffSignIn({ email, password }, deps) {
  const log = (eventType, userId) =>
    logSignInEvent(deps, { eventType, userId, email, portal: 'STAFF' });

  const found = await repo.findUserForSignIn(email);
  const matches = await passwordMatches(found?.passwordHash, password);
  const user = found && { ...found, email };

  // AC3, AC4: unknown email, customer, super admin or switched-off account: one answer
  if (!usable(user)) {
    await log('LOGIN_FAILED', user?.id);
    return { outcome: STAFF_SIGN_IN.INVALID };
  }

  if (user.locked) {
    await log('LOGIN_FAILED', user.id);
    return { outcome: STAFF_SIGN_IN.LOCKED };
  }

  if (!matches) {
    const lockedNow = await repo.recordFailedSignIn(user.id);
    await log('LOGIN_FAILED', user.id);
    if (lockedNow) await log('LOCKOUT', user.id);
    return { outcome: STAFF_SIGN_IN.INVALID };
  }

  await sendNewCode(user, deps);
  return { outcome: STAFF_SIGN_IN.CODE_SENT, userId: user.id };
}

/**
 * W-23 "Resend code": a new code replaces the old one, which stops working (AC2).
 * @param {string} userId From the half-signed-in session, never from the form.
 */
export async function resendSignInCode(userId, deps) {
  const user = await repo.findUserById(userId);
  if (!usable(user)) return { outcome: STAFF_SIGN_IN.INVALID };
  if (user.locked) return { outcome: STAFF_SIGN_IN.LOCKED };
  await sendNewCode(user, deps);
  return { outcome: STAFF_SIGN_IN.CODE_SENT };
}

/**
 * W-23: check the code. Wrong or expired codes count toward the AD-02 lockout (AC2,
 * MS-APP-13); the 5th in a row locks the account and cancels the code.
 * @param {string} userId From the half-signed-in session, never from the form.
 * @param {string} code Validated: 6 digits.
 * @returns {Promise<{ outcome: string, role?: string }>}
 */
export async function confirmSignInCode(userId, code, deps) {
  const log = (eventType) => logSignInEvent(deps, { eventType, userId, portal: 'STAFF' });

  const user = await repo.findUserById(userId);
  // Disabled, re-roled or removed since the password step
  if (!usable(user)) {
    await repo.cancelOpenSignInCodes(userId);
    await log('LOGIN_FAILED');
    return { outcome: STAFF_SIGN_IN.INVALID };
  }
  if (user.locked) {
    await log('MFA_FAILED');
    return { outcome: STAFF_SIGN_IN.LOCKED };
  }

  const open = await repo.findOpenSignInCode(userId);
  const matches = open !== undefined && (await signInCodeMatches(open.codeHash, code));
  // Single use: a right code that is already used (a race) or expired still fails
  const accepted = matches && !open.expired && (await repo.useSignInCode(open.id));

  if (!accepted) {
    if (open !== undefined) await repo.recordWrongSignInCode(open.id);
    const lockedNow = await repo.recordFailedSignIn(userId);
    await log('MFA_FAILED');
    if (lockedNow) {
      await repo.cancelOpenSignInCodes(userId);
      await log('LOCKOUT');
      return { outcome: STAFF_SIGN_IN.LOCKED };
    }
    // An expired or replaced code says so, so the user knows to ask for a new one
    const stale = open === undefined || open.expired;
    return { outcome: stale ? STAFF_SIGN_IN.EXPIRED_CODE : STAFF_SIGN_IN.WRONG_CODE };
  }

  await repo.recordSuccessfulSignIn(userId);
  await log('LOGIN_SUCCESS');
  return { outcome: STAFF_SIGN_IN.SIGNED_IN, role: user.role };
}
