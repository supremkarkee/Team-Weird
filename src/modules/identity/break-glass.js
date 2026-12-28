// T-73.4: break glass (US-SA-01, US-SA-03, W-43, W-45, AD-09, AD-14, EC-52). The super admin
// signs in with three factors: the password, a code emailed to the dedicated break-glass
// mailbox (staff-sign-in-service.js), then the offline recovery code (here). At sign-out the
// recovery code is replaced and the new one is shown once.
//
// The recovery code is stored only as an Argon2id hash. It is never logged, kept in the
// session or put in a URL (ERD §7: never logged).
import { randomInt } from 'node:crypto';
import { hash, verify, argon2id } from 'argon2';
import * as repo from './repository.js';
import { logSignInEvent } from './sign-in-service.js';
import { withTransaction } from '../../shared/db.js';

// EC-52: 20 characters, shown as four groups of five. No 0, O, 1, I, L or U, which are easy
// to misread when copied by hand. About 98 bits of randomness.
const ALPHABET = 'ABCDEFGHJKMNPQRSTVWXYZ23456789';
const GROUPS = 4;
const GROUP_LENGTH = 5;
const CODE_LENGTH = GROUPS * GROUP_LENGTH;

export const BREAK_GLASS = Object.freeze({
  SIGNED_IN: 'SIGNED_IN',
  INVALID: 'INVALID', // the one generic outcome for any missing or wrong factor (AC2)
  LOCKED: 'LOCKED', // AD-02
});

/**
 * What the person typed, in the stored form: capitals, without spaces or dashes. Undefined
 * if it cannot be a recovery code; that counts as a wrong one (US-SA-01 AC2).
 * @param {unknown} value
 * @returns {string | undefined}
 */
export function normaliseRecoveryCode(value) {
  if (typeof value !== 'string') return undefined;
  const code = value.replace(/[\s-]+/g, '').toUpperCase();
  if (code.length !== CODE_LENGTH) return undefined;
  return [...code].every((character) => ALPHABET.includes(character)) ? code : undefined;
}

/** A new random recovery code, grouped for display: XXXXX-XXXXX-XXXXX-XXXXX. */
export function createRecoveryCode() {
  const characters = Array.from(
    { length: CODE_LENGTH },
    () => ALPHABET[randomInt(ALPHABET.length)],
  );
  const groups = [];
  for (let i = 0; i < CODE_LENGTH; i += GROUP_LENGTH) {
    groups.push(characters.slice(i, i + GROUP_LENGTH).join(''));
  }
  return groups.join('-');
}

/**
 * AD-14, US-SA-01 AC3: the break-glass mailbox, or undefined if it is not set up or is a
 * garage admin's or tech admin's address. A compromised admin mailbox must never receive
 * break-glass codes, so then no code is sent at all.
 * @param {string | undefined} breakGlassEmail from configuration (BREAK_GLASS_EMAIL)
 */
export async function breakGlassMailbox(breakGlassEmail) {
  if (typeof breakGlassEmail !== 'string' || breakGlassEmail.trim() === '') return undefined;
  const mailbox = breakGlassEmail.trim().toLowerCase();
  return (await repo.isAdminMailbox(mailbox)) ? undefined : mailbox;
}

/**
 * W-43 step 3, US-SA-01: check the offline recovery code, after the password and the emailed
 * code. A wrong or missing code counts toward the AD-02 lockout (AC2). Success starts the
 * super admin session and is logged as BREAK_GLASS_LOGIN (AC4, ERD §7).
 * @param {string} userId from the half-signed-in session, never from the form
 * @param {string | undefined} recoveryCode normalised; undefined if it was not a code at all
 * @param {{ securityLog: { record: Function }, request: object }} deps
 * @returns {Promise<{ outcome: string, role?: string }>}
 */
export async function confirmRecoveryCode(userId, recoveryCode, deps) {
  const log = (eventType) => logSignInEvent(deps, { eventType, userId, portal: 'STAFF' });

  const user = await repo.findUserById(userId);
  if (user?.role !== 'SUPER_ADMIN' || user.status !== 'ACTIVE') {
    await log('LOGIN_FAILED');
    return { outcome: BREAK_GLASS.INVALID };
  }
  if (user.locked) {
    await log('MFA_FAILED');
    return { outcome: BREAK_GLASS.LOCKED };
  }

  const stored = await repo.findRecoveryCodeHash(userId);
  let matches = false;
  if (stored !== undefined && recoveryCode !== undefined) {
    try {
      matches = await verify(stored, recoveryCode);
    } catch {
      matches = false; // a malformed stored hash never signs anyone in
    }
  }

  if (!matches) {
    const lockedNow = await repo.recordFailedSignIn(userId);
    await log('MFA_FAILED');
    if (lockedNow) {
      await log('LOCKOUT');
      return { outcome: BREAK_GLASS.LOCKED };
    }
    return { outcome: BREAK_GLASS.INVALID };
  }

  await repo.recordSuccessfulSignIn(userId);
  await log('BREAK_GLASS_LOGIN');
  return { outcome: BREAK_GLASS.SIGNED_IN, role: user.role };
}

/**
 * US-SA-03 AC1, AD-09: replace the recovery code. The old one stops working at once. The new
 * one is returned for W-45 to show once; only its hash is stored.
 * @param {string} userId the super admin
 * @param {{ db?: object }} [options] a transaction client, or the pool
 * @returns {Promise<string>} the new code, grouped for display
 * @throws {Error} if the account is not the super admin (nothing changes)
 */
export async function replaceRecoveryCode(userId, { db } = {}) {
  const code = createRecoveryCode();
  const recoveryCodeHash = await hash(normaliseRecoveryCode(code), { type: argon2id });
  const replace = (client) => repo.setRecoveryCodeHash(userId, recoveryCodeHash, client);
  const replaced = db ? await replace(db) : await withTransaction(replace);
  if (!replaced) throw new Error('The recovery code can be replaced only for the super admin');
  return code;
}
