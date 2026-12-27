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

// ---------------------------------------------------------------------------
// T-71.4: W-41 Logs (US-STF-05, ERD §7). SELECT only: nothing here, or anywhere in the app,
// changes or removes a log row (US-STF-05 AC2), and the tables refuse it anyway (append-only
// trigger). attempted_identifier_hash is never selected: it means nothing to a reader.

/** SECURITY_EVENT.event_type, as allowed by migrations/1796863950572_logging.sql (ERD §7). */
export const SECURITY_EVENT_TYPES = Object.freeze([
  'LOGIN_SUCCESS',
  'LOGIN_FAILED',
  'LOCKOUT',
  'MFA_FAILED',
  'PASSWORD_CHANGED',
  'EMAIL_CHANGED',
  'SESSION_REVOKED',
  'ACCESS_DENIED',
  'RATE_LIMITED',
  'BREAK_GLASS_LOGIN',
  'PASSWORD_RESET_SENT',
  'REAUTH_FAILED',
]);

/** AUDIT_EVENT.action, as allowed by migrations/1796863950572_logging.sql (ERD §7). */
export const AUDIT_ACTIONS = Object.freeze([
  'BOOKING_HELD',
  'BOOKING_CONFIRMED',
  'BOOKING_EXPIRED',
  'BOOKING_FLAGGED',
  'BOOKING_RESOLVED',
  'BOOKING_COMPLETED',
  'BOOKING_NO_SHOW',
  'BOOKING_CANCELLED_BY_CUSTOMER',
  'BOOKING_CANCELLED_BY_ADMIN',
  'BOOKING_UNRESOLVED',
  'BOOKING_TECHNICIAN_MOVED',
  'BOOKING_REASSIGNED',
  'BOOKING_RESCHEDULED',
  'BOOKING_REALLOCATED',
  'TRANSITION_CONFLICT',
  'TRANSACTION_STARTED',
  'TRANSACTION_SUCCEEDED',
  'TRANSACTION_FAILED',
  'MANUAL_SETTLEMENT_RECORDED',
  'EXTERNAL_REFUND_RECORDED',
  'BALANCE_OUTSTANDING',
  'INVOICE_ISSUED',
  'CONFIG_CHANGED',
  'SERVICE_CREATED',
  'SERVICE_CHANGED',
  'BAY_RETIRED',
  'BAY_REACTIVATED',
  'DAY_CLOSED',
  'DAY_REOPENED',
  'UNAVAILABILITY_RECORDED',
  'UNAVAILABILITY_REMOVED',
  'STAFF_CREATED',
  'STAFF_DISABLED',
  'STAFF_ENABLED',
  'STAFF_ROLE_CHANGED',
  'PASSWORD_RESET_SENT',
]);

// Shared by both log reads. $1 is the garage time zone (CFG-01): the filter days are garage
// days, both included (EC-50). The user is matched by email, lower case on both sides.
// Newest first, then by ID, so paging is stable when two events share a time.
const LOG_FILTERS = (typeColumn) => `
  WHERE ($2::text IS NULL OR ${typeColumn} = $2)
    AND ($3::text IS NULL OR lower(u.email) = $3)
    AND ($4::date IS NULL OR e.occurred_at >= ($4::date)::timestamp AT TIME ZONE $1)
    AND ($5::date IS NULL OR e.occurred_at < ($5::date + 1)::timestamp AT TIME ZONE $1)
  ORDER BY e.occurred_at DESC, e.id DESC
  LIMIT $6 OFFSET $7`;

const logParameters = ({ timeZone, type, email, fromDay, toDay, limit, offset }) => [
  timeZone,
  type,
  email,
  fromDay,
  toDay,
  limit,
  offset,
];

/**
 * US-STF-05 AC1: security events matching the filters, newest first.
 *
 * @param {{ timeZone: string, type: string|null, email: string|null, fromDay: string|null,
 *   toDay: string|null, limit: number, offset: number }} criteria
 * @param {Pick<import('pg').PoolClient, 'query'>} [db]
 */
export async function findSecurityEvents(criteria, db = pool) {
  const { rows } = await db.query(
    `SELECT e.id, to_char(e.occurred_at AT TIME ZONE $1, 'YYYY-MM-DD HH24:MI:SS') AS occurred,
            e.event_type, u.email, e.portal, e.ip_address, e.user_agent
     FROM security_event AS e
     LEFT JOIN app_user AS u ON u.id = e.user_id
     ${LOG_FILTERS('e.event_type')}`,
    logParameters(criteria),
  );
  return rows.map((row) => ({
    id: row.id,
    occurred: row.occurred,
    eventType: row.event_type,
    email: row.email,
    portal: row.portal,
    ipAddress: row.ip_address,
    userAgent: row.user_agent,
  }));
}

/**
 * US-STF-05 AC1: audit events matching the filters, newest first. The user is the actor.
 *
 * @param {{ timeZone: string, type: string|null, email: string|null, fromDay: string|null,
 *   toDay: string|null, limit: number, offset: number }} criteria
 * @param {Pick<import('pg').PoolClient, 'query'>} [db]
 */
export async function findAuditEvents(criteria, db = pool) {
  const { rows } = await db.query(
    `SELECT e.id, to_char(e.occurred_at AT TIME ZONE $1, 'YYYY-MM-DD HH24:MI:SS') AS occurred,
            e.action, e.actor_type, u.email AS actor_email, e.actor_role_snapshot,
            e.entity_type, e.entity_id, e.from_state, e.to_state, e.reason, e.details
     FROM audit_event AS e
     LEFT JOIN app_user AS u ON u.id = e.actor_user_id
     ${LOG_FILTERS('e.action')}`,
    logParameters(criteria),
  );
  return rows.map((row) => ({
    id: row.id,
    occurred: row.occurred,
    action: row.action,
    actorType: row.actor_type,
    actorEmail: row.actor_email,
    actorRole: row.actor_role_snapshot,
    entityType: row.entity_type,
    entityId: row.entity_id,
    fromState: row.from_state,
    toState: row.to_state,
    reason: row.reason,
    details: row.details,
  }));
}
