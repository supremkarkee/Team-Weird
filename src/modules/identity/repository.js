// SQL only (CONTRIBUTING §3). Every function takes an optional `db` so a service
// can run it inside a transaction; otherwise it uses the shared pool.
import { pool } from '../../shared/db.js';

// AD-13: verification links are valid for 24 hours, measured by the database clock (BR-45).
const VERIFICATION_LIFETIME = '24 hours';

/** The account using this (lower-case) email, or undefined. */
export async function findUserByEmail(email, db = pool) {
  const { rows } = await db.query(
    `SELECT id, role, status, email_verified_at AS "emailVerifiedAt"
     FROM app_user WHERE email = $1`,
    [email],
  );
  return rows[0];
}

/** US-AUTH-01 AC1, AC5: a new, unverified account, always with role CUSTOMER. */
export async function insertCustomer({ email, passwordHash, fullName, phoneNumber }, db) {
  const { rows } = await db.query(
    `INSERT INTO app_user (email, password_hash, role)
     VALUES ($1, $2, 'CUSTOMER')
     RETURNING id`,
    [email, passwordHash],
  );
  const userId = rows[0].id;
  await db.query(
    `INSERT INTO customer_profile (user_id, full_name, phone_number)
     VALUES ($1, $2, $3)`,
    [userId, fullName, phoneNumber],
  );
  return userId;
}

/** Store a verification token's hash, valid for 24 hours from now. */
export async function insertVerificationToken(userId, tokenHash, db = pool) {
  await db.query(
    `INSERT INTO email_token (user_id, purpose, token_hash, expires_at)
     VALUES ($1, 'EMAIL_VERIFICATION', $2, now() + $3::interval)`,
    [userId, tokenHash, VERIFICATION_LIFETIME],
  );
}

/** Cancel any verification links still open for this user (a new one replaces them). */
export async function cancelOpenVerificationTokens(userId, db = pool) {
  await db.query(
    `UPDATE email_token SET used_at = now()
     WHERE user_id = $1 AND purpose = 'EMAIL_VERIFICATION' AND used_at IS NULL`,
    [userId],
  );
}

/**
 * US-AUTH-01 AC6: mark the token used, only if it is unused and unexpired.
 * Returns the user ID, or undefined if the link is unknown, used or expired.
 */
export async function useVerificationToken(tokenHash, db) {
  const { rows } = await db.query(
    `UPDATE email_token SET used_at = now()
     WHERE token_hash = $1 AND purpose = 'EMAIL_VERIFICATION'
       AND used_at IS NULL AND expires_at > now()
     RETURNING user_id AS "userId"`,
    [tokenHash],
  );
  return rows[0]?.userId;
}

/** US-AUTH-01 AC2: the email is verified (the first time only). */
export async function markEmailVerified(userId, db) {
  await db.query(
    `UPDATE app_user SET email_verified_at = now()
     WHERE id = $1 AND email_verified_at IS NULL`,
    [userId],
  );
}

// AD-02: 5 failed sign-ins in a row lock the account for 15 minutes.
export const MAX_FAILED_SIGN_INS = 5;
const LOCK_DURATION = '15 minutes';

/** US-AUTH-02: what sign-in needs to know about the account using this email. */
export async function findUserForSignIn(email, db = pool) {
  const { rows } = await db.query(
    `SELECT id, role, status, password_hash AS "passwordHash",
            email_verified_at AS "emailVerifiedAt",
            (locked_until IS NOT NULL AND locked_until > now()) AS locked
     FROM app_user WHERE email = $1`,
    [email],
  );
  return rows[0];
}

/**
 * AD-02: count one more failure; the 5th in a row locks the account for 15 minutes
 * and starts the count again. Returns true if this failure locked the account.
 */
export async function recordFailedSignIn(userId, db = pool) {
  const { rows } = await db.query(
    `UPDATE app_user
     SET failed_login_count = CASE WHEN failed_login_count + 1 >= $2 THEN 0
                                   ELSE failed_login_count + 1 END,
         locked_until = CASE WHEN failed_login_count + 1 >= $2 THEN now() + $3::interval
                             ELSE locked_until END
     WHERE id = $1
     RETURNING (locked_until IS NOT NULL AND locked_until > now()) AS "lockedNow"`,
    [userId, MAX_FAILED_SIGN_INS, LOCK_DURATION],
  );
  return rows[0]?.lockedNow === true;
}

/** The right password: failures in a row start again from zero. */
export async function clearFailedSignIns(userId, db = pool) {
  await db.query(
    `UPDATE app_user SET failed_login_count = 0, locked_until = NULL WHERE id = $1`,
    [userId],
  );
}

/** US-AUTH-02 AC1: a successful sign-in. */
export async function recordSuccessfulSignIn(userId, db = pool) {
  await db.query(
    `UPDATE app_user
     SET failed_login_count = 0, locked_until = NULL, last_login_at = now()
     WHERE id = $1`,
    [userId],
  );
}
