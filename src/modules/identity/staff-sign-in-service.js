// US-AUTH-03 staff sign-in with an emailed code (W-22, W-23), NFR-SEC-07, AD-02, AD-13.
// Business rules live here (CONTRIBUTING §3). Every outcome is written to the security
// log (ERD §7) for the STAFF portal: LOGIN_FAILED, MFA_FAILED, LOCKOUT, LOGIN_SUCCESS.
import * as repo from './repository.js';
import { createSignInCode, signInCodeMatches } from './email-tokens.js';
import { logSignInEvent, passwordMatches } from './sign-in-service.js';
import { breakGlassMailbox } from './break-glass.js';
import { withTransaction } from '../../shared/db.js';
import { MailError } from '../../shared/mail.js';

// Staff who sign in with password + emailed code. SUPPORT is reserved.
const CODE_SIGN_IN_ROLES = new Set(['TECHNICIAN', 'GARAGE_ADMIN', 'TECH_ADMIN']);

// T-73.4, US-SA-01: the super admin also starts here, but the code goes to the break-glass
// mailbox (AD-14) and an accepted code leads to the offline recovery code step
// (break-glass.js), never straight to a session. Any wrong factor gives the generic answer.
const BREAK_GLASS_ROLE = 'SUPER_ADMIN';
const isBreakGlass = (user) => user?.role === BREAK_GLASS_ROLE;

export const STAFF_SIGN_IN = Object.freeze({
  CODE_SENT: 'CODE_SENT', // password right: a code is on its way
  SIGNED_IN: 'SIGNED_IN', // code right: the session starts
  INVALID: 'INVALID', // the one generic outcome for any wrong detail (AC3, AC4)
  RECOVERY_CODE_NEEDED: 'RECOVERY_CODE_NEEDED', // US-SA-01: break glass, code right
  LOCKED: 'LOCKED', // AD-02
  WRONG_CODE: 'WRONG_CODE', // AC2
  EXPIRED_CODE: 'EXPIRED_CODE', // AC2: expired, used or replaced
});

function breakGlassCodeEmail(to, code) {
  return {
    to,
    subject: 'Break-glass sign-in code',
    text:
      `The break-glass sign-in code is ${code}\n\n` +
      'It expires in 10 minutes and can be used once. It is needed, with the offline ' +
      'recovery code, to sign in as the super admin.\n\n' +
      'If nobody is restoring admin access right now, someone knows the super admin ' +
      'password: tell the garage admin and tech admin at once.',
  };
}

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
  user !== undefined &&
  (CODE_SIGN_IN_ROLES.has(user.role) || isBreakGlass(user)) &&
  user.status === 'ACTIVE';

/**
 * Create a new code (cancelling any open one) and email it. A mail failure is not shown
 * to the visitor differently: they can press Resend. The code and address are never logged.
 * The super admin's code goes to the break-glass mailbox, never to the account's own email.
 * @param {{ id: string, email: string, role: string }} user
 * @param {{ sendMail: Function }} deps
 * @param {string} [mailbox] the checked break-glass mailbox, for the super admin
 */
async function sendNewCode(user, { sendMail }, mailbox) {
  const { code, codeHash } = await createSignInCode();
  await withTransaction((db) => repo.replaceSignInCode(user.id, codeHash, db));
  try {
    await sendMail(
      isBreakGlass(user) ? breakGlassCodeEmail(mailbox, code) : signInCodeEmail(user.email, code),
    );
  } catch (err) {
    if (!(err instanceof MailError)) throw err;
    console.error('Staff sign-in code email could not be sent');
  }
}

/**
 * AD-14, US-SA-01 AC3: the break-glass mailbox, checked every time a code would be sent.
 * Missing, or an admin's own address: no code goes anywhere, and only that is reported.
 */
async function checkedMailbox(deps) {
  const mailbox = await breakGlassMailbox(deps.breakGlassEmail);
  if (mailbox === undefined) {
    console.error('Break-glass code not sent: BREAK_GLASS_EMAIL is missing or an admin mailbox');
  }
  return mailbox;
}

/**
 * W-22: the password step. The right password does not start a session: it sends a code.
 * The run of failures is NOT reset here, only once the code is accepted, so re-entering
 * the password cannot buy more code guesses (MS-APP-13).
 * @param {{ email: string, password: string }} input Validated; email in lower case.
 * @param {{ securityLog: { record: Function }, sendMail: Function, request: object,
 *   breakGlassEmail?: string }} deps
 * @returns {Promise<{ outcome: string, userId?: string, breakGlass?: true }>}
 */
export async function startStaffSignIn({ email, password }, deps) {
  const log = (eventType, userId) =>
    logSignInEvent(deps, { eventType, userId, email, portal: 'STAFF' });

  const found = await repo.findUserForSignIn(email);
  const matches = await passwordMatches(found?.passwordHash, password);
  const user = found && { ...found, email };

  // AC3, AC4: unknown email, customer or switched-off account: one answer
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

  if (isBreakGlass(user)) {
    // US-SA-01 AC2, AC3: with no safe mailbox the sign-in fails like any wrong detail
    const mailbox = await checkedMailbox(deps);
    if (mailbox === undefined) {
      await log('LOGIN_FAILED', user.id);
      return { outcome: STAFF_SIGN_IN.INVALID };
    }
    await sendNewCode(user, deps, mailbox);
    return { outcome: STAFF_SIGN_IN.CODE_SENT, userId: user.id, breakGlass: true };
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
  if (isBreakGlass(user)) {
    const mailbox = await checkedMailbox(deps);
    if (mailbox === undefined) return { outcome: STAFF_SIGN_IN.INVALID };
    await sendNewCode(user, deps, mailbox);
    return { outcome: STAFF_SIGN_IN.CODE_SENT };
  }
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
    // US-SA-01 AC2: for break glass, any wrong factor gives only the generic answer
    if (isBreakGlass(user)) {
      await repo.cancelOpenSignInCodes(userId);
      return { outcome: STAFF_SIGN_IN.INVALID };
    }
    // An expired or replaced code says so, so the user knows to ask for a new one
    const stale = open === undefined || open.expired;
    return { outcome: stale ? STAFF_SIGN_IN.EXPIRED_CODE : STAFF_SIGN_IN.WRONG_CODE };
  }

  // US-SA-01: break glass needs the recovery code too. Nothing is reset yet, so the run of
  // failures goes on counting until all three factors are right.
  if (isBreakGlass(user)) return { outcome: STAFF_SIGN_IN.RECOVERY_CODE_NEEDED };

  await repo.recordSuccessfulSignIn(userId);
  await log('LOGIN_SUCCESS');
  return { outcome: STAFF_SIGN_IN.SIGNED_IN, role: user.role };
}
