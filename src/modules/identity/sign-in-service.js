// US-AUTH-02 customer sign-in, AD-02 lockout (W-04).
// Business rules live here (CONTRIBUTING §3). Every outcome is written to the
// security log (ERD §7): LOGIN_SUCCESS, LOGIN_FAILED and LOCKOUT.
import { hash, verify, argon2id } from 'argon2';
import * as repo from './repository.js';

export const SIGN_IN = Object.freeze({
  SIGNED_IN: 'SIGNED_IN',
  INVALID: 'INVALID', // the one generic outcome for any wrong detail (AC3, AC5)
  LOCKED: 'LOCKED', // AC4
  UNVERIFIED: 'UNVERIFIED', // AC2
});

/**
 * Write one sign-in security event (ERD §7). A logging failure must not change what the
 * visitor sees, so it is reported and swallowed. For an unknown account only a hash of
 * what was typed is stored.
 */
export async function logSignInEvent(
  { securityLog, request },
  { eventType, userId, email, portal },
) {
  try {
    await securityLog.record({
      eventType,
      userId: userId ?? null,
      attemptedIdentifier: userId ? undefined : email,
      portal,
      ...request,
    });
  } catch (err) {
    console.error('securityLog failed', { requestId: request.requestId, err: err.message });
  }
}

// Unknown emails are checked against this hash too, so they take as long as real ones.
let timingHash;
function getTimingHash() {
  timingHash ??= hash('no account has this password', { type: argon2id });
  return timingHash;
}

/** Argon2id check; an unknown account is checked against a dummy hash (same timing). */
export async function passwordMatches(passwordHash, password) {
  try {
    return await verify(passwordHash ?? (await getTimingHash()), password);
  } catch {
    return false; // a malformed stored hash never signs anyone in
  }
}

/**
 * @param {{ email: string, password: string }} input Validated; email in lower case.
 * @param {{ securityLog: { record: Function }, request: { ipAddress?: string, userAgent?: string, requestId?: string } }} deps
 * @returns {Promise<{ outcome: string, userId?: string }>}
 */
export async function signIn({ email, password }, { securityLog, request }) {
  const log = (eventType, userId) =>
    logSignInEvent({ securityLog, request }, { eventType, userId, email, portal: 'APP' });

  const user = await repo.findUserForSignIn(email);
  const matches = await passwordMatches(user?.passwordHash, password);

  // AC3, AC5: unknown email, staff account or switched-off account: one generic answer
  if (!user || user.role !== 'CUSTOMER' || user.status !== 'ACTIVE') {
    await log('LOGIN_FAILED', user?.id);
    return { outcome: SIGN_IN.INVALID };
  }

  // AC4: while locked, even the right password is refused
  if (user.locked) {
    await log('LOGIN_FAILED', user.id);
    return { outcome: SIGN_IN.LOCKED };
  }

  if (!matches) {
    const lockedNow = await repo.recordFailedSignIn(user.id);
    await log('LOGIN_FAILED', user.id);
    if (lockedNow) await log('LOCKOUT', user.id);
    return { outcome: SIGN_IN.INVALID };
  }

  // AC2: the right password, but the email is not verified yet
  if (!user.emailVerifiedAt) {
    await repo.clearFailedSignIns(user.id);
    await log('LOGIN_FAILED', user.id);
    return { outcome: SIGN_IN.UNVERIFIED };
  }

  await repo.recordSuccessfulSignIn(user.id);
  await log('LOGIN_SUCCESS', user.id);
  return { outcome: SIGN_IN.SIGNED_IN, userId: user.id };
}
