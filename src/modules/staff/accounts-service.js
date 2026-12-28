// T-51.3: the tech admin manages staff accounts (US-STF-01 to US-STF-04, W-39, W-40,
// AD-07). Business rules and transactions live here (CONTRIBUTING §3).
//
// Kept apart from service.js, which bookings and garage import for listActiveTechnicians:
// this file loads identity and mail, which those modules do not need.
//
// Every change writes an AUDIT_EVENT whose entity is the target USER, in the same
// transaction (ERD §7). Changes that end the target's sessions, and every reset sent, also
// write a SECURITY_EVENT whose user_id is the tech admin ("Staff actions on another
// account", ERD §7). Refusals that would let a tech admin escalate or lock the garage out
// are 403s, which the error handler logs as ACCESS_DENIED (MS-APP-09).
//
// T-52.3 (#90), BR-34, US-BK-18: when a technician is disabled or moved to another role,
// their future bookings are handed to bookings.flagForReassignment after the commit (it runs
// its own transaction per booking, F/C-3): each is moved to a free technician where possible
// (BR-33), otherwise flagged for the garage admin (W-28 lists flagged bookings).
import { withTransaction } from '../../shared/db.js';
import * as audit from '../../shared/audit.js';
import { record as recordSecurityEvent } from '../../shared/securityLog.js';
import { revokeAllSessionsForUser } from '../../shared/session-store.js';
import {
  ConflictError,
  ForbiddenError,
  NotFoundError,
  ValidationError,
  isUniqueViolation,
} from '../../shared/errors.js';
import { prepareAdminPasswordReset, sendStaffActivation } from '../identity/index.js';
import * as bookings from '../bookings/index.js';
import * as repo from './repository.js';

export { MANAGED_ROLES } from './repository.js';

// US-STF-01 AC2, US-STF-03 AC3: never created or given by the tech admin.
const RESERVED_ROLES = new Set(['SUPER_ADMIN', 'SUPPORT']);

/** Why a change was refused without being a security event: shown on W-39. */
export const REFUSED = Object.freeze({
  LAST_TECH_ADMIN: 'last_tech_admin', // AD-07
  NOT_ACTIVE: 'not_active',
  NOT_DISABLED: 'not_disabled',
  SAME_ROLE: 'same_role',
});

/**
 * Only the tech admin, from the session (NFR-SEC-01). The app also guards the routes; this
 * check means no other caller can use these functions by mistake.
 */
function requireTechAdmin(actor) {
  if (actor?.role !== 'TECH_ADMIN' || typeof actor.id !== 'string') {
    throw new ForbiddenError('wrong_role');
  }
}

/** AD-07, MS-APP-09: never a change to the tech admin's own account. */
function refuseOwnAccount(targetId, actor) {
  if (targetId === actor.id) throw new ForbiddenError('own_account');
}

/** US-STF-01 AC2, US-STF-03 AC3: a reserved role is a 403; anything else unknown a 400. */
function checkNewRole(role) {
  if (RESERVED_ROLES.has(role)) throw new ForbiddenError('reserved_role');
  if (!repo.MANAGED_ROLES.includes(role)) {
    throw new ValidationError({ role: 'Choose Technician, Garage admin or Tech admin' });
  }
}

/**
 * Lock the active tech admins, then the target (the order every change uses), and check
 * the target is a staff account the tech admin manages. The super admin, SUPPORT and
 * customers are not (US-STF-02, US-STF-03): a 403.
 */
async function lockStaffTarget(targetId, db) {
  const activeTechAdmins = await repo.lockActiveTechAdmins(db);
  const target = await repo.findAccountForUpdate(targetId, db);
  if (target === undefined) throw new NotFoundError('No such account');
  if (!repo.MANAGED_ROLES.includes(target.role)) throw new ForbiddenError('not_staff');
  return { target, activeTechAdmins };
}

/** AD-07: this change would leave no active tech admin. */
function isLastTechAdmin(target, activeTechAdmins) {
  return (
    target.role === 'TECH_ADMIN' &&
    target.status === 'ACTIVE' &&
    activeTechAdmins.filter((id) => id !== target.id).length === 0
  );
}

const actorFields = (actor) => ({
  actorType: 'USER',
  actorUserId: actor.id,
  actorRoleSnapshot: actor.role,
});

/** ERD §7: the SECURITY_EVENT for a staff action, naming the tech admin. */
function securityEvent(eventType, actor, request = {}, db) {
  const { ipAddress, userAgent, requestId } = request;
  return recordSecurityEvent(
    { eventType, userId: actor.id, portal: 'STAFF', ipAddress, userAgent, requestId },
    db,
  );
}

/**
 * T-52.3, BR-34: after a technician is disabled or moved to another role (and that change
 * has committed), move or flag every future booking they had. Only safe metadata is logged
 * if it fails: the account change stands, and some bookings may already be handled.
 * @returns {Promise<{ moved: number, flagged: number } | { unverified: true }>}
 */
async function handleTechnicianBookings(technicianId, actor, request) {
  try {
    const results = await bookings.flagForReassignment(technicianId, undefined, actor, {
      requestId: request.requestId,
    });
    const moved = results.filter(
      (b) => b.status === 'CONFIRMED' && b.technicianId && b.technicianId !== technicianId,
    ).length;
    const flagged = results.filter((b) => b.status === 'REASSIGNMENT_REQUIRED').length;
    if (moved + flagged === results.length) return { moved, flagged };
    console.error({ event: 'staff.reassignment_unverified', requestId: request.requestId });
  } catch (error) {
    console.error({
      event: 'staff.reassignment_unverified',
      requestId: request.requestId,
      errorType: error?.constructor?.name,
      errorCode: typeof error?.code === 'string' ? error.code : undefined,
    });
  }
  return { unverified: true };
}

// The account changes themselves, shared by the tech admin (W-39) and the super admin
// (W-44, T-73.4). Each runs in the caller's transaction, after the caller has locked the
// target and checked who may change it.

/** US-STF-02 AC1, US-SA-02 AC1: disable, end every session, log it (ERD §7). */
async function applyDisable(target, actor, request, db) {
  await repo.setAccountStatus(target.id, 'DISABLED', db);
  await revokeAllSessionsForUser(target.id, { db });
  await audit.record(
    {
      ...actorFields(actor),
      action: 'STAFF_DISABLED',
      entityType: 'USER',
      entityId: target.id,
      fromState: 'ACTIVE',
      toState: 'DISABLED',
      requestId: request.requestId,
    },
    db,
  );
  await securityEvent('SESSION_REVOKED', actor, request, db);
}

/** US-STF-02 AC3, US-SA-02 AC1: re-enable, log it (ERD §7). */
async function applyEnable(target, actor, request, db) {
  await repo.setAccountStatus(target.id, 'ACTIVE', db);
  await audit.record(
    {
      ...actorFields(actor),
      action: 'STAFF_ENABLED',
      entityType: 'USER',
      entityId: target.id,
      fromState: 'DISABLED',
      toState: 'ACTIVE',
      requestId: request.requestId,
    },
    db,
  );
}

/**
 * US-STF-04, US-SA-02 AC1: end the current password and sessions and prepare the link,
 * logged twice (ERD §7). Returns what delivers the email after the commit.
 */
async function applyPasswordReset(target, actor, request, db) {
  const prepared = await prepareAdminPasswordReset(target.id, { db });
  await audit.record(
    {
      ...actorFields(actor),
      action: 'PASSWORD_RESET_SENT',
      entityType: 'USER',
      entityId: target.id,
      requestId: request.requestId,
    },
    db,
  );
  await securityEvent('PASSWORD_RESET_SENT', actor, request, db);
  return prepared;
}

/**
 * W-39: every staff account, for the list.
 * @returns {Promise<Array<{ id, email, role, status, fullName, hasPassword }>>}
 */
export async function listStaff(actor) {
  requireTechAdmin(actor);
  return repo.listStaffAccounts();
}

/**
 * US-STF-01: create a staff account with one role, then email the activation link
 * (US-AUTH-04). The tech admin never sees or sets the password.
 * @param {{ fullName: string, email: string, role: string }} input validated
 * @param {{ id: string, role: string }} actor
 * @param {{ sendMail: Function, request?: object }} deps
 * @returns {Promise<{ userId: string, sent: boolean }>} sent is false if the email failed
 * @throws {ForbiddenError} not a tech admin, or SUPER_ADMIN or SUPPORT asked for (403)
 * @throws {ValidationError} an unknown role, or the email already has an account (400)
 */
export async function createStaff(input, actor, { sendMail, request = {} }) {
  requireTechAdmin(actor);
  checkNewRole(input.role);
  const { fullName, email, role } = input;

  let userId;
  try {
    userId = await withTransaction(async (db) => {
      const id = await repo.insertStaffAccount({ email, role, fullName, createdBy: actor.id }, db);
      await audit.record(
        {
          ...actorFields(actor),
          action: 'STAFF_CREATED',
          entityType: 'USER',
          entityId: id,
          details: { role },
          requestId: request.requestId,
        },
        db,
      );
      return id;
    });
  } catch (error) {
    // The only unique column a new account can clash on is its email
    if (isUniqueViolation(error)) {
      throw new ValidationError({ email: 'An account already uses this email address' });
    }
    throw error;
  }

  // After the commit, so no email goes out for an account that was rolled back
  const { sent } = await sendStaffActivation(userId, { sendMail });
  return { userId, sent };
}

/**
 * US-STF-02 AC1, AC4: disable a staff account. Its sessions end at once and it can no
 * longer sign in (the session store and sign-in both refuse a disabled account). A
 * technician's future bookings are then moved or flagged (US-STF-02 AC2, BR-34, T-52.3).
 * @returns {Promise<{ bookings?: { moved: number, flagged: number } | { unverified: true } }>}
 *   bookings only for a technician
 * @throws {ForbiddenError} own account, or not a managed staff account (403, logged)
 * @throws {ConflictError} the last active tech admin, or not active (409)
 */
export async function disableStaff(targetId, actor, { request = {} } = {}) {
  requireTechAdmin(actor);
  refuseOwnAccount(targetId, actor);
  const role = await withTransaction(async (db) => {
    const { target, activeTechAdmins } = await lockStaffTarget(targetId, db);
    if (target.status !== 'ACTIVE') throw new ConflictError(REFUSED.NOT_ACTIVE);
    if (isLastTechAdmin(target, activeTechAdmins)) {
      throw new ConflictError(REFUSED.LAST_TECH_ADMIN);
    }
    await applyDisable(target, actor, request, db);
    return target.role;
  });
  if (role !== 'TECHNICIAN') return {};
  return { bookings: await handleTechnicianBookings(targetId, actor, request) };
}

/**
 * US-STF-02 AC3: re-enable a disabled staff account, so it can sign in again.
 * @throws {ForbiddenError} own account, or not a managed staff account (403, logged)
 * @throws {ConflictError} not disabled (409)
 */
export async function enableStaff(targetId, actor, { request = {} } = {}) {
  requireTechAdmin(actor);
  refuseOwnAccount(targetId, actor);
  await withTransaction(async (db) => {
    const { target } = await lockStaffTarget(targetId, db);
    if (target.status !== 'DISABLED') throw new ConflictError(REFUSED.NOT_DISABLED);
    await applyEnable(target, actor, request, db);
  });
}

/**
 * US-STF-03: change a staff member's role. All their sessions end, so the new role applies
 * from their next sign-in. A technician moved to another role has their future bookings
 * moved or flagged (US-STF-03 AC2, BR-34, T-52.3).
 * @returns {Promise<{ bookings?: { moved: number, flagged: number } | { unverified: true } }>}
 *   bookings only when a technician moves to another role
 * @throws {ForbiddenError} own account, SUPER_ADMIN or SUPPORT, or not a managed staff
 *   account (403, logged)
 * @throws {ValidationError} an unknown role (400)
 * @throws {ConflictError} the same role, or it would leave no active tech admin (409)
 */
export async function changeStaffRole(targetId, newRole, actor, { request = {} } = {}) {
  requireTechAdmin(actor);
  refuseOwnAccount(targetId, actor);
  checkNewRole(newRole);
  const fromRole = await withTransaction(async (db) => {
    const { target, activeTechAdmins } = await lockStaffTarget(targetId, db);
    if (target.role === newRole) throw new ConflictError(REFUSED.SAME_ROLE);
    if (isLastTechAdmin(target, activeTechAdmins)) {
      throw new ConflictError(REFUSED.LAST_TECH_ADMIN);
    }
    await repo.setAccountRole(target.id, newRole, db);
    await revokeAllSessionsForUser(target.id, { db });
    await audit.record(
      {
        ...actorFields(actor),
        action: 'STAFF_ROLE_CHANGED',
        entityType: 'USER',
        entityId: target.id,
        details: { role: { from: target.role, to: newRole } },
        requestId: request.requestId,
      },
      db,
    );
    await securityEvent('SESSION_REVOKED', actor, request, db);
    return target.role;
  });
  if (fromRole !== 'TECHNICIAN') return {};
  return { bookings: await handleTechnicianBookings(targetId, actor, request) };
}

/**
 * US-STF-04: send an account a password-reset link. Any active account except the super
 * admin (and the tech admin's own: they use Change password). Their current password stops
 * working and their sessions end at once; the link goes only to their own address
 * (MS-APP-10). Logged as PASSWORD_RESET_SENT twice: a SECURITY_EVENT naming the tech admin
 * and an AUDIT_EVENT naming the target (ERD §7).
 * @returns {Promise<{ sent: boolean }>} sent is false if the email failed
 * @throws {ForbiddenError} own account or the super admin (403, logged: US-STF-04 AC2)
 * @throws {ConflictError} not active (409)
 */
export async function sendStaffPasswordReset(targetId, actor, { sendMail, request = {} }) {
  requireTechAdmin(actor);
  refuseOwnAccount(targetId, actor);
  const reset = await withTransaction(async (db) => {
    const target = await repo.findAccountForUpdate(targetId, db);
    if (target === undefined) throw new NotFoundError('No such account');
    if (target.role === 'SUPER_ADMIN') throw new ForbiddenError('super_admin');
    if (target.status !== 'ACTIVE') throw new ConflictError(REFUSED.NOT_ACTIVE);
    return applyPasswordReset(target, actor, request, db);
  });
  return reset.deliver({ sendMail });
}

// ---------------------------------------------------------------------------
// T-73.4: the super admin restores admin access (US-SA-02, W-44, AD-08, EC-52). Only garage
// admin and tech admin accounts, and only disable, enable and send a password reset: nothing
// for customers, technicians, bookings or money (AC2). The tech admin's last-tech-admin guard
// (AD-07) does not apply here: after a breach the super admin may need to disable even the
// last tech admin. Every change ends that account's sessions (AC1) and is logged as for W-39,
// naming the super admin.

/** AD-08: the accounts the super admin can restore or lock down. */
export const RESTORABLE_ROLES = Object.freeze(['GARAGE_ADMIN', 'TECH_ADMIN']);

/** Only the super admin, from the session (NFR-SEC-01). The app also guards the routes. */
function requireSuperAdmin(actor) {
  if (actor?.role !== 'SUPER_ADMIN' || typeof actor.id !== 'string') {
    throw new ForbiddenError('wrong_role');
  }
}

/** Lock the target and check it is a garage admin or tech admin account (403 otherwise). */
async function lockRestorableTarget(targetId, db) {
  const target = await repo.findAccountForUpdate(targetId, db);
  if (target === undefined) throw new NotFoundError('No such account');
  if (!RESTORABLE_ROLES.includes(target.role)) throw new ForbiddenError('not_admin');
  return target;
}

/**
 * W-44: the garage admin and tech admin accounts.
 * @returns {Promise<Array<{ id, email, role, status, fullName, hasPassword }>>}
 */
export async function listRestorableAccounts(actor) {
  requireSuperAdmin(actor);
  return (await repo.listStaffAccounts()).filter((a) => RESTORABLE_ROLES.includes(a.role));
}

/**
 * US-SA-02 AC1: disable a garage admin or tech admin account; its sessions end at once.
 * @throws {ForbiddenError} not the super admin, or not an admin account (403, logged)
 * @throws {ConflictError} not active (409)
 */
export async function restoreDisable(targetId, actor, { request = {} } = {}) {
  requireSuperAdmin(actor);
  await withTransaction(async (db) => {
    const target = await lockRestorableTarget(targetId, db);
    if (target.status !== 'ACTIVE') throw new ConflictError(REFUSED.NOT_ACTIVE);
    await applyDisable(target, actor, request, db);
  });
}

/**
 * US-SA-02 AC1: re-enable a garage admin or tech admin account. Any session it still had
 * ends too, so it starts again from a fresh sign-in.
 * @throws {ForbiddenError} not the super admin, or not an admin account (403, logged)
 * @throws {ConflictError} not disabled (409)
 */
export async function restoreEnable(targetId, actor, { request = {} } = {}) {
  requireSuperAdmin(actor);
  await withTransaction(async (db) => {
    const target = await lockRestorableTarget(targetId, db);
    if (target.status !== 'DISABLED') throw new ConflictError(REFUSED.NOT_DISABLED);
    await applyEnable(target, actor, request, db);
    await revokeAllSessionsForUser(target.id, { db });
  });
}

/**
 * US-SA-02 AC1: send a garage admin or tech admin a password-reset link, to their own
 * address only. Their current password stops working and their sessions end at once.
 * @returns {Promise<{ sent: boolean }>} sent is false if the email failed
 * @throws {ForbiddenError} not the super admin, or not an admin account (403, logged)
 * @throws {ConflictError} not active (409)
 */
export async function restoreSendPasswordReset(targetId, actor, { sendMail, request = {} }) {
  requireSuperAdmin(actor);
  const reset = await withTransaction(async (db) => {
    const target = await lockRestorableTarget(targetId, db);
    if (target.status !== 'ACTIVE') throw new ConflictError(REFUSED.NOT_ACTIVE);
    return applyPasswordReset(target, actor, request, db);
  });
  return reset.deliver({ sendMail });
}
