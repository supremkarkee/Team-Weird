// SQL only (CONTRIBUTING §3). Every function accepts an optional database
// connection so callers can read through an existing transaction.
import { pool } from '../../shared/db.js';

const TECHNICIAN_COLUMNS = 'u.id, sp.full_name';

const toTechnician = (row) => ({
  id: row.id,
  fullName: row.full_name,
});

/**
 * Read the active technician accounts needed by availability and allocation.
 *
 * @param {Pick<import('pg').PoolClient, 'query'>} [db] Pool or transaction client.
 * @returns {Promise<Array<{id: string, fullName: string}>>} Technicians ordered
 *   by name and then UUID.
 */
export async function listActiveTechnicians(db = pool) {
  const { rows } = await db.query(
    `SELECT ${TECHNICIAN_COLUMNS}
     FROM app_user AS u
     INNER JOIN staff_profile AS sp ON sp.user_id = u.id
     WHERE u.role = 'TECHNICIAN' AND u.status = 'ACTIVE'
     ORDER BY sp.full_name ASC, u.id ASC`,
  );
  return rows.map(toTechnician);
}

// ---------------------------------------------------------------------------
// T-51.3: staff accounts (US-STF-01 to US-STF-04, W-39). Writes take the caller's
// transaction client.

/** The roles the tech admin manages (US-STF-01). Never SUPER_ADMIN or SUPPORT. */
export const MANAGED_ROLES = Object.freeze(['TECHNICIAN', 'GARAGE_ADMIN', 'TECH_ADMIN']);

const toAccount = (row) =>
  row && {
    id: row.id,
    email: row.email,
    role: row.role,
    status: row.status,
    fullName: row.full_name,
    hasPassword: row.has_password,
  };

/** W-39: every staff account the tech admin manages, by name then UUID. */
export async function listStaffAccounts(db = pool) {
  const { rows } = await db.query(
    `SELECT u.id, u.email, u.role, u.status, sp.full_name,
            (u.password_hash IS NOT NULL) AS has_password
     FROM app_user AS u
     LEFT JOIN staff_profile AS sp ON sp.user_id = u.id
     WHERE u.role = ANY ($1::text[])
     ORDER BY sp.full_name ASC NULLS LAST, u.id ASC`,
    [MANAGED_ROLES],
  );
  return rows.map(toAccount);
}

/**
 * AD-07: lock every active tech admin, lowest ID first, and return their IDs. Taken
 * before the target's own row, in the same order by every staff change, so two changes
 * at once cannot both leave the garage without a tech admin, and cannot deadlock.
 */
export async function lockActiveTechAdmins(db) {
  const { rows } = await db.query(
    `SELECT id FROM app_user WHERE role = 'TECH_ADMIN' AND status = 'ACTIVE'
     ORDER BY id FOR UPDATE`,
  );
  return rows.map((row) => row.id);
}

/** Any account, locked for the change; undefined if there is none. */
export async function findAccountForUpdate(id, db) {
  const { rows } = await db.query(
    `SELECT u.id, u.email, u.role, u.status, sp.full_name,
            (u.password_hash IS NOT NULL) AS has_password
     FROM app_user AS u
     LEFT JOIN staff_profile AS sp ON sp.user_id = u.id
     WHERE u.id = $1
     FOR UPDATE OF u`,
    [id],
  );
  return toAccount(rows[0]);
}

/**
 * US-STF-01 AC1: a new staff account with one role and no password: the staff member
 * sets it from the activation email (US-AUTH-04). Returns the new ID. A taken email is a
 * unique violation for the caller to report.
 */
export async function insertStaffAccount({ email, role, fullName, createdBy }, db) {
  const { rows } = await db.query(
    `INSERT INTO app_user (email, password_hash, role) VALUES ($1, NULL, $2) RETURNING id`,
    [email, role],
  );
  const { id } = rows[0];
  await db.query(`INSERT INTO staff_profile (user_id, full_name, created_by) VALUES ($1, $2, $3)`, [
    id,
    fullName,
    createdBy,
  ]);
  return id;
}

/** US-STF-02: ACTIVE or DISABLED. */
export async function setAccountStatus(id, status, db) {
  await db.query('UPDATE app_user SET status = $2 WHERE id = $1', [id, status]);
}

/** US-STF-03: one of MANAGED_ROLES. */
export async function setAccountRole(id, role, db) {
  await db.query('UPDATE app_user SET role = $2 WHERE id = $1', [id, role]);
}
