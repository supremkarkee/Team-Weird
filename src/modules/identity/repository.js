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
  await db.query(`UPDATE app_user SET failed_login_count = 0, locked_until = NULL WHERE id = $1`, [
    userId,
  ]);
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

/** US-AUTH-07: the stored hash, to check the current password before a change. */
export async function findPasswordHashById(userId, db = pool) {
  const { rows } = await db.query(
    'SELECT password_hash AS "passwordHash" FROM app_user WHERE id = $1',
    [userId],
  );
  return rows[0]?.passwordHash;
}

// NFR-SEC-07, AD-13: a staff sign-in code is valid for 10 minutes (database clock, BR-45).
const SIGN_IN_CODE_LIFETIME = '10 minutes';

/** US-AUTH-03: what the code step needs to know about the account. */
export async function findUserById(userId, db = pool) {
  const { rows } = await db.query(
    `SELECT id, email, role, status,
            (locked_until IS NOT NULL AND locked_until > now()) AS locked
     FROM app_user WHERE id = $1`,
    [userId],
  );
  return rows[0];
}

/**
 * NFR-SEC-07: a new code cancels any open one. Runs in the caller's transaction, which
 * first locks the user row, so two requests at once cannot both leave a code open.
 */
export async function replaceSignInCode(userId, codeHash, db) {
  await db.query('SELECT id FROM app_user WHERE id = $1 FOR UPDATE', [userId]);
  await cancelOpenSignInCodes(userId, db);
  await db.query(
    `INSERT INTO email_token (user_id, purpose, token_hash, expires_at)
     VALUES ($1, 'SIGN_IN_CODE', $2, now() + $3::interval)`,
    [userId, codeHash, SIGN_IN_CODE_LIFETIME],
  );
}

/** Cancel the user's open sign-in code, if any (a new code, or the account locked). */
export async function cancelOpenSignInCodes(userId, db = pool) {
  await db.query(
    `UPDATE email_token SET used_at = now()
     WHERE user_id = $1 AND purpose = 'SIGN_IN_CODE' AND used_at IS NULL`,
    [userId],
  );
}

/** The user's one open sign-in code (unused), and whether it has expired. */
export async function findOpenSignInCode(userId, db = pool) {
  const { rows } = await db.query(
    `SELECT id, token_hash AS "codeHash", (expires_at <= now()) AS expired
     FROM email_token
     WHERE user_id = $1 AND purpose = 'SIGN_IN_CODE' AND used_at IS NULL`,
    [userId],
  );
  return rows[0];
}

/** Single use: mark the code used, only if it is still unused and unexpired. */
export async function useSignInCode(tokenId, db = pool) {
  const { rowCount } = await db.query(
    `UPDATE email_token SET used_at = now()
     WHERE id = $1 AND used_at IS NULL AND expires_at > now()`,
    [tokenId],
  );
  return rowCount === 1;
}

/** Keep a count of wrong guesses on the code itself (ERD §1 failed_attempts). */
export async function recordWrongSignInCode(tokenId, db = pool) {
  await db.query('UPDATE email_token SET failed_attempts = failed_attempts + 1 WHERE id = $1', [
    tokenId,
  ]);
}

// AD-03, AD-13: a staff activation link is valid for 72 hours (database clock, BR-45).
const ACTIVATION_LIFETIME = '72 hours';

/** Store an activation link's hash, valid for 72 hours from now. No role checks here (T-51). */
export async function insertActivationToken(userId, tokenHash, db = pool) {
  await db.query(
    `INSERT INTO email_token (user_id, purpose, token_hash, expires_at)
     VALUES ($1, 'STAFF_ACTIVATION', $2, now() + $3::interval)`,
    [userId, tokenHash, ACTIVATION_LIFETIME],
  );
}

/**
 * EC-36: cancel the user's open activation links. A new link cancels any older open one,
 * and setting the password cancels any others.
 */
export async function cancelOpenActivationTokens(userId, db = pool) {
  await db.query(
    `UPDATE email_token SET used_at = now()
     WHERE user_id = $1 AND purpose = 'STAFF_ACTIVATION' AND used_at IS NULL`,
    [userId],
  );
}

/**
 * The account an activation link belongs to, if the link is unused and unexpired.
 * Read-only: opening the page does not use up the link.
 */
export async function findOpenActivation(tokenHash, db = pool) {
  const { rows } = await db.query(
    `SELECT u.id, u.status
     FROM email_token t JOIN app_user u ON u.id = t.user_id
     WHERE t.token_hash = $1 AND t.purpose = 'STAFF_ACTIVATION'
       AND t.used_at IS NULL AND t.expires_at > now()`,
    [tokenHash],
  );
  return rows[0];
}

/**
 * US-AUTH-04 AC2: mark the link used, only if it is unused and unexpired.
 * Returns the user ID, or undefined if the link is unknown, used or expired.
 */
export async function useActivationToken(tokenHash, db) {
  const { rows } = await db.query(
    `UPDATE email_token SET used_at = now()
     WHERE token_hash = $1 AND purpose = 'STAFF_ACTIVATION'
       AND used_at IS NULL AND expires_at > now()
     RETURNING user_id AS "userId"`,
    [tokenHash],
  );
  return rows[0]?.userId;
}

/** US-AUTH-04 AC1: the staff member's own password; any lockout is cleared. */
export async function setPassword(userId, passwordHash, db) {
  await db.query(
    `UPDATE app_user
     SET password_hash = $2, failed_login_count = 0, locked_until = NULL
     WHERE id = $1`,
    [userId, passwordHash],
  );
}

// AD-13: password-reset links are valid for 30 minutes, by the database clock (BR-45).
// These token functions check only the link, never the account's role: T-51 (US-STF-04)
// reuses them for staff resets. Who may get a link is decided by the service.
const PASSWORD_RESET_LIFETIME = '30 minutes';

/** US-AUTH-08 AC1: store a reset link's hash, valid for 30 minutes from now. */
export async function insertPasswordResetToken(userId, tokenHash, db = pool) {
  await db.query(
    `INSERT INTO email_token (user_id, purpose, token_hash, expires_at)
     VALUES ($1, 'PASSWORD_RESET', $2, now() + $3::interval)`,
    [userId, tokenHash, PASSWORD_RESET_LIFETIME],
  );
}

/** NFR-SEC-12: cancel every reset link still open for this user. */
export async function cancelOpenPasswordResetTokens(userId, db = pool) {
  await db.query(
    `UPDATE email_token SET used_at = now()
     WHERE user_id = $1 AND purpose = 'PASSWORD_RESET' AND used_at IS NULL`,
    [userId],
  );
}

/** True if this reset link is unused and unexpired. Changes nothing. */
export async function isPasswordResetTokenUsable(tokenHash, db = pool) {
  const { rows } = await db.query(
    `SELECT 1 FROM email_token
     WHERE token_hash = $1 AND purpose = 'PASSWORD_RESET'
       AND used_at IS NULL AND expires_at > now()`,
    [tokenHash],
  );
  return rows.length > 0;
}

/**
 * US-AUTH-08 AC2, AC3: use up the reset link. Returns the user ID, or undefined if the
 * link is unknown, used or expired. Only one of two simultaneous attempts can win.
 */
export async function usePasswordResetToken(tokenHash, db) {
  const { rows } = await db.query(
    `UPDATE email_token SET used_at = now()
     WHERE token_hash = $1 AND purpose = 'PASSWORD_RESET'
       AND used_at IS NULL AND expires_at > now()
     RETURNING user_id AS "userId"`,
    [tokenHash],
  );
  return rows[0]?.userId;
}

// US-ACC-02, EC-45: an email-change link lasts as long as a verification link, 24 hours
// (AD-13), by the database clock (BR-45). Like the reset-token functions, these check only
// the link, never the account's role: accounts decides who may change their email.
const EMAIL_CHANGE_LIFETIME = '24 hours';

/** EC-45, NFR-SEC-12: cancel every email-change link still open for this user. */
export async function cancelOpenEmailChangeTokens(userId, db = pool) {
  await db.query(
    `UPDATE email_token SET used_at = now()
     WHERE user_id = $1 AND purpose = 'EMAIL_CHANGE' AND used_at IS NULL`,
    [userId],
  );
}

/** ERD §1: store an email-change link's hash with the new address it is waiting to confirm. */
export async function insertEmailChangeToken(userId, tokenHash, pendingEmail, db) {
  await db.query(
    `INSERT INTO email_token (user_id, purpose, token_hash, expires_at, pending_email)
     VALUES ($1, 'EMAIL_CHANGE', $2, now() + $3::interval, $4)`,
    [userId, tokenHash, EMAIL_CHANGE_LIFETIME, pendingEmail],
  );
}

/**
 * US-ACC-02 AC1: use up the link. Returns { userId, newEmail }, or undefined if the link
 * is unknown, used or expired. Only one of two simultaneous attempts can win.
 */
export async function useEmailChangeToken(tokenHash, db) {
  const { rows } = await db.query(
    `UPDATE email_token SET used_at = now()
     WHERE token_hash = $1 AND purpose = 'EMAIL_CHANGE'
       AND used_at IS NULL AND expires_at > now()
     RETURNING user_id AS "userId", pending_email AS "newEmail"`,
    [tokenHash],
  );
  return rows[0];
}

/** The account's sign-in email, locked until the caller's transaction ends. */
export async function lockEmail(userId, db) {
  const { rows } = await db.query('SELECT email FROM app_user WHERE id = $1 FOR UPDATE', [userId]);
  return rows[0]?.email;
}

/** US-ACC-02 AC1: the new sign-in email. The unique constraint refuses a taken address. */
export async function updateEmail(userId, email, db) {
  await db.query('UPDATE app_user SET email = $2 WHERE id = $1', [userId, email]);
}

// ---------------------------------------------------------------------------
// T-51.3, US-STF-04: a password reset sent by the tech admin.

/**
 * US-STF-04 AC1: the account's current password stops working. The emailed link sets a
 * new one. A sign-in lockout is left alone until then (EC-34: the reset clears it).
 */
export async function clearPassword(userId, db) {
  await db.query('UPDATE app_user SET password_hash = NULL WHERE id = $1', [userId]);
}

/** The role of the account a reset link belongs to, if the link is still usable. */
export async function findPasswordResetTokenRole(tokenHash, db = pool) {
  const { rows } = await db.query(
    `SELECT u.role FROM email_token t JOIN app_user u ON u.id = t.user_id
     WHERE t.token_hash = $1 AND t.purpose = 'PASSWORD_RESET'
       AND t.used_at IS NULL AND t.expires_at > now()`,
    [tokenHash],
  );
  return rows[0]?.role;
}

// ---------------------------------------------------------------------------
// T-73.4: break glass (US-SA-01, US-SA-03, AD-09, AD-14, EC-52). The recovery code is stored
// only as an Argon2id hash, on the SUPER_ADMIN account (ERD §1: the database allows it
// on no other role).

/** US-SA-01: the stored recovery code hash, or undefined. Never leaves identity. */
export async function findRecoveryCodeHash(userId, db = pool) {
  const { rows } = await db.query(
    `SELECT recovery_code_hash AS "recoveryCodeHash" FROM app_user
     WHERE id = $1 AND role = 'SUPER_ADMIN'`,
    [userId],
  );
  return rows[0]?.recoveryCodeHash ?? undefined;
}

/** US-SA-03: replace the recovery code hash. True if the super admin account was found. */
export async function setRecoveryCodeHash(userId, recoveryCodeHash, db = pool) {
  const { rowCount } = await db.query(
    `UPDATE app_user SET recovery_code_hash = $2 WHERE id = $1 AND role = 'SUPER_ADMIN'`,
    [userId, recoveryCodeHash],
  );
  return rowCount === 1;
}

/** The one SUPER_ADMIN account's ID, for the new-code command (scripts/). */
export async function findSuperAdminId(db = pool) {
  const { rows } = await db.query(
    "SELECT id FROM app_user WHERE role = 'SUPER_ADMIN' ORDER BY created_at, id",
  );
  return rows.length === 1 ? rows[0].id : undefined;
}

/**
 * AD-14, US-SA-01 AC3: true if a garage admin or tech admin account uses this email, in any
 * case, active or not. The break-glass mailbox must be none of theirs.
 */
export async function isAdminMailbox(email, db = pool) {
  const { rows } = await db.query(
    `SELECT 1 FROM app_user
     WHERE role IN ('GARAGE_ADMIN', 'TECH_ADMIN') AND lower(email) = lower($1) LIMIT 1`,
    [email],
  );
  return rows.length > 0;
}
