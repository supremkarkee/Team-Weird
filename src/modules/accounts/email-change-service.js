// US-ACC-02 change my email (W-19), EC-45. The flow and its emails live here; identity owns
// USER.email, EMAIL_TOKEN and the password check, used through identity's index.js.
// The security log records REAUTH_FAILED (wrong password) and EMAIL_CHANGED (ERD §7).
import { withTransaction } from '../../shared/db.js';
import { appLink, MailError } from '../../shared/mail.js';
import { revokeAllSessionsForUser } from '../../shared/session-store.js';
import {
  checkCurrentPassword,
  confirmEmailChange,
  createEmailChangeToken,
  isEmailInUse,
} from '../identity/index.js';
import * as repo from './repository.js';

export const EMAIL_CHANGE = Object.freeze({
  SENT: 'SENT', // W-19 "check your new inbox" (also shown when the email is taken, AC2)
  WRONG_PASSWORD: 'WRONG_PASSWORD', // W-19 state: wrong password (AC3)
  SAME_EMAIL: 'SAME_EMAIL', // EC-45: "That is already your email."
});

function confirmLinkEmail(to, token) {
  return {
    to,
    subject: 'Confirm your new email address',
    text:
      'Someone asked to use this address to sign in to their garage account.\n\n' +
      'Open this link within 24 hours to confirm it:\n\n' +
      `${appLink('/confirm-email', { token })}\n\n` +
      'Nothing changes until the link is opened. If this was not you, you can ignore this email.',
  };
}

// AC4, EC-45: the notice never names the new address
function changedNoticeEmail(to) {
  return {
    to,
    subject: 'Your sign-in email was changed',
    text:
      'The email address you sign in to your garage account with has just been changed, ' +
      'and you have been signed out everywhere.\n\n' +
      'If this was not you, contact the garage straight away.',
  };
}

/** A mail failure never changes what the customer sees. Addresses and bodies are not logged. */
async function sendQuietly(sendMail, email) {
  try {
    await sendMail(email);
  } catch (err) {
    if (!(err instanceof MailError)) throw err;
    console.error('Email change email could not be sent');
  }
}

/**
 * US-ACC-02 AC1 to AC3. In this order (EC-45): the password first, so a wrong one stops
 * everything; then the same-email check; then the taken check, which only someone who knows
 * the password reaches. A taken email gets the same result as any other, with no link and no
 * email (AC2).
 * @param {string} customerId From req.user.id, never from the form.
 * @param {{ newEmail: string, currentPassword: string }} input Validated; newEmail lower case.
 * @param {{ securityLog: { record: Function }, request: object, sendMail: Function }} deps
 * @returns {Promise<string>} One of EMAIL_CHANGE.
 */
export async function requestEmailChange(customerId, { newEmail, currentPassword }, deps) {
  if (!(await checkCurrentPassword(customerId, currentPassword, deps))) {
    return EMAIL_CHANGE.WRONG_PASSWORD;
  }
  const profile = await repo.findProfile(customerId);
  if (profile?.email === newEmail) return EMAIL_CHANGE.SAME_EMAIL;
  if (await isEmailInUse(newEmail)) return EMAIL_CHANGE.SENT;

  const token = await withTransaction((db) => createEmailChangeToken(customerId, newEmail, { db }));
  await sendQuietly(deps.sendMail, confirmLinkEmail(newEmail, token));
  return EMAIL_CHANGE.SENT;
}

/**
 * US-ACC-02 AC1, AC4: the emailed link switches the sign-in email. No sign-in needed: the
 * link proves the new inbox, and the change needed the password (EC-45). In one transaction
 * the email changes and every session of the account ends; then EMAIL_CHANGED is logged and
 * the old address is told.
 * @param {string} token Raw token from the link.
 * @param {{ securityLog: { record: Function }, request: object, sendMail: Function }} deps
 * @returns {Promise<boolean>} true if the email changed.
 */
export async function confirmNewEmail(token, { securityLog, request, sendMail }) {
  const changed = await withTransaction(async (db) => {
    const result = await confirmEmailChange(token, { db });
    if (result) await revokeAllSessionsForUser(result.userId, { db }); // EC-45
    return result;
  });
  if (!changed) return false;

  try {
    await securityLog.record({
      eventType: 'EMAIL_CHANGED',
      userId: changed.userId,
      portal: 'APP',
      ...request,
    });
  } catch (err) {
    // The email has changed; a logging failure must not hide that
    console.error('securityLog failed', { requestId: request.requestId, err: err.message });
  }
  await sendQuietly(sendMail, changedNoticeEmail(changed.oldEmail));
  return true;
}
