// T-50.3, US-ACC-03 Delete my account (W-21), BR-41, ERD §1, §2, §5 and §7.
// Business rules and the transaction live here (CONTRIBUTING §3). Other modules are used
// only through their index.js. The customer ID always comes from the session.
//
// Lock order (agreed with bookings in T-43.2): the customer's vehicles first, so a booking
// being created or confirmed for one of them finishes before the BR-41 check, and one
// started afterwards waits and then finds the vehicle archived. Then the USER and profile
// rows, then the BR-41 check, then the changes. All in one transaction: if any step fails,
// nothing is deleted (US-ACC-03; payments' purge contract).
//
// No audit event: ERD §7's action list has no account deletion. The security log records
// REAUTH_FAILED for a wrong password and SESSION_REVOKED when the account's sessions end.
import { withTransaction } from '../../shared/db.js';
import { NotFoundError } from '../../shared/errors.js';
import { record as recordSecurityEvent } from '../../shared/securityLog.js';
import * as bookings from '../bookings/index.js';
import * as payments from '../payments/index.js';
import * as vehicles from '../vehicles/index.js';
import {
  anonymiseCustomerUser,
  checkCurrentPassword,
  lockUserForDeletion,
} from '../identity/index.js';
import * as repo from './repository.js';

export const DELETE_ACCOUNT = Object.freeze({
  DELETED: 'DELETED',
  WRONG_PASSWORD: 'WRONG_PASSWORD', // W-21: wrong password, nothing changed
  BLOCKED: 'BLOCKED', // BR-41: an active booking or a balance owed, nothing changed
});

/**
 * BR-41 for W-21, before the customer types anything (US-ACC-03 AC1). Only a preview:
 * deleteAccount checks again under its locks.
 * @param {string} customerId from req.user.id
 * @returns {Promise<{ hasActiveBookings: boolean, hasOutstandingBalance: boolean }>}
 */
export async function deletionBlockers(customerId) {
  return withTransaction((db) => bookings.customerBlockers(customerId, { db }));
}

const isBlocked = (b) => b.hasActiveBookings || b.hasOutstandingBalance;

/**
 * US-ACC-03: delete the signed-in customer's account.
 * AC4: a wrong password changes nothing and is logged as REAUTH_FAILED.
 * AC1, BR-41: an active booking or a balance owed changes nothing.
 * AC2: profile overwritten, status DELETED, vehicles archived with VIN and registration
 * cleared, payment tokens purged, every session ended. AC3: bookings, transactions and
 * invoices stay.
 * @param {string} customerId from req.user.id, never from the form
 * @param {string} password as typed
 * @param {{ securityLog: { record: Function }, request?: object }} deps
 * @returns {Promise<{ outcome: string, blockers?: object }>}
 */
export async function deleteAccount(customerId, password, deps) {
  const { securityLog, request = {} } = deps;

  // Before the transaction: Argon2id is slow and must not hold locks
  if (!(await checkCurrentPassword(customerId, password, { securityLog, request }))) {
    return { outcome: DELETE_ACCOUNT.WRONG_PASSWORD };
  }

  return withTransaction(async (db) => {
    await vehicles.lockForOwnerDeletion(customerId, { db });
    const user = await lockUserForDeletion(customerId, { db });
    const profile = await repo.lockProfile(customerId, db);
    if (!user || user.role !== 'CUSTOMER' || user.status !== 'ACTIVE' || !profile) {
      throw new NotFoundError('No active customer account');
    }

    const blockers = await bookings.customerBlockers(customerId, { db });
    if (isBlocked(blockers)) return { outcome: DELETE_ACCOUNT.BLOCKED, blockers };

    await payments.purgeTokensForCustomer(customerId, { db });
    await vehicles.archiveForOwnerDeletion(customerId, { db });
    await repo.anonymiseProfile(customerId, db);
    if (!(await anonymiseCustomerUser(customerId, { db }))) {
      throw new NotFoundError('No active customer account');
    }
    // ERD §7: sessions revoked. Written in the transaction, so it is there only if the
    // deletion is.
    const { ipAddress, userAgent, requestId } = request;
    await recordSecurityEvent(
      {
        eventType: 'SESSION_REVOKED',
        userId: customerId,
        portal: 'APP',
        ipAddress,
        userAgent,
        requestId,
      },
      db,
    );
    return { outcome: DELETE_ACCOUNT.DELETED };
  });
}
