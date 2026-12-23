// Business rules, ownership and transactions (CONTRIBUTING 3).
// No audit event here: ERD 7 does not list vehicle changes.
// No 403 logging here either: the shared errorHandler logs every 403.
import * as repo from './repository.js';
import { withTransaction } from '../../shared/db.js';
import {
  ForbiddenError,
  ConflictError,
  ValidationError,
  isUniqueViolation,
} from '../../shared/errors.js';
import * as bookings from '../bookings/index.js'; // other modules only through index.js

const DUPLICATE_PLATE = { registrationNumber: 'This vehicle is already on your account.' };
const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function isDuplicatePlate(err) {
  return isUniqueViolation(err, 'vehicle_owner_registration_active_uq');
}

/** US-VEH-02 AC1: only my own, non-archived vehicles. */
export async function listMyVehicles(ownerId) {
  return repo.listActiveByOwner(ownerId);
}

/**
 * Read the vehicle details permitted to an authorised staff workflow.
 *
 * Archived vehicles are deliberately included because ERD §2 preserves them
 * for historical booking and service-history views. A well-formed but unknown
 * ID returns `undefined`; a malformed ID throws `TypeError` before any query is
 * issued. This function does not perform staff-role or record-level
 * authorisation; its callers must do so. Database failures propagate unchanged.
 *
 * @param {string} vehicleId Vehicle UUID.
 * @param {{db?: Pick<import('pg').PoolClient, 'query'>}} [options] Optional
 *   shared pool or transaction client.
 * @returns {Promise<{
 *   id: string,
 *   registrationNumber: string|null,
 *   make: string,
 *   model: string,
 *   manufactureYear: number,
 *   fuelType: 'PETROL'|'DIESEL'|'HYBRID'|'ELECTRIC',
 *   transmission: 'MANUAL'|'AUTOMATIC'|null,
 *   mileage: number|null,
 *   vin: string|null
 * }|undefined>} Vehicle details, or `undefined` when no vehicle has that ID.
 */
export async function getForStaff(vehicleId, { db } = {}) {
  if (typeof vehicleId !== 'string' || !UUID_PATTERN.test(vehicleId)) {
    throw new TypeError('vehicleId must be a UUID');
  }
  return repo.findForStaff(vehicleId, db);
}

/** US-VEH-01: the owner always comes from the session, never from the form (AC3). */
export async function addVehicle(ownerId, input) {
  try {
    return await repo.insert({ ...input, ownerId });
  } catch (err) {
    if (isDuplicatePlate(err)) throw new ValidationError(DUPLICATE_PLATE); // AC2
    throw err;
  }
}

/**
 * US-VEH-02 AC3: another customer's vehicle, an archived one, or a missing one
 * all get the same 403, so the response never reveals which IDs exist.
 * With `db` (a transaction client) the row is also locked.
 */
export async function getOwnedVehicle(ownerId, vehicleId, db) {
  const vehicle = db ? await repo.findByIdForUpdate(vehicleId, db) : await repo.findById(vehicleId);
  if (!vehicle || vehicle.ownerId !== ownerId || vehicle.archivedAt) {
    throw new ForbiddenError('not_owner');
  }
  return vehicle;
}

/** US-VEH-02 AC2: save edits; existing bookings keep their own snapshot (BR-30). */
export async function updateVehicle(ownerId, vehicleId, input) {
  return withTransaction(async (db) => {
    const vehicle = await getOwnedVehicle(ownerId, vehicleId, db); // locks the vehicle row
    try {
      return await repo.update(vehicle.id, input, db);
    } catch (err) {
      if (isDuplicatePlate(err)) throw new ValidationError(DUPLICATE_PLATE);
      throw err;
    }
  });
}

/**
 * T-43.2, BR-43: the vehicle lock agreed with bookings. Booking creation (a checkout
 * hold, or a deposit that confirms a booking) calls this inside its own transaction,
 * before its BR-12 day and bay locks, so the lock order is always vehicle, then day, then
 * bay. It shares the row lock (FOR SHARE): while the booking's transaction is open the
 * vehicle cannot be archived, and a booking started while an archive is in progress waits
 * for it and then sees the vehicle archived.
 *
 * @param {string} ownerId the customer, from the session
 * @param {string} vehicleId
 * @param {{ db: import('pg').PoolClient }} options the caller's transaction client
 * @returns {Promise<object | undefined>} the vehicle, or undefined if it is missing,
 *   archived or someone else's (the caller refuses the booking)
 * @throws {TypeError} called without a transaction client, or with a malformed ID
 */
export async function lockForBooking(ownerId, vehicleId, { db } = {}) {
  if (!db) throw new TypeError('lockForBooking needs a transaction client (db)');
  if (typeof vehicleId !== 'string' || !UUID_PATTERN.test(vehicleId)) {
    throw new TypeError('vehicleId must be a UUID');
  }
  const vehicle = await repo.findByIdForShare(vehicleId, db);
  if (!vehicle || vehicle.ownerId !== ownerId || vehicle.archivedAt) return undefined;
  return vehicle;
}

/** US-VEH-03, BR-43: cannot archive a vehicle with an active booking. */
export async function archiveVehicle(ownerId, vehicleId) {
  await withTransaction(async (db) => {
    const vehicle = await getOwnedVehicle(ownerId, vehicleId, db); // locks the vehicle row
    if (await bookings.hasActiveBookingForVehicle(vehicle.id, { db })) {
      throw new ConflictError('vehicle_has_active_booking');
    }
    await repo.archive(vehicle.id, db);
  });
}

/**
 * T-50.3, US-ACC-03: step 1 of deleting a customer account, inside the accounts module's
 * deletion transaction and before bookings.customerBlockers. Locks every vehicle of the
 * customer (FOR UPDATE), so no booking for them can be created or confirmed (T-43.2,
 * lockForBooking) until the deletion commits or rolls back.
 * @param {string} ownerId the customer, from the session
 * @param {{ db: import('pg').PoolClient }} options the caller's transaction client
 */
export async function lockForOwnerDeletion(ownerId, { db } = {}) {
  if (!db) throw new TypeError('lockForOwnerDeletion needs a transaction client (db)');
  if (typeof ownerId !== 'string' || !UUID_PATTERN.test(ownerId)) {
    throw new TypeError('ownerId must be a UUID');
  }
  await repo.lockAllByOwner(ownerId, db);
}

/**
 * T-50.3, US-ACC-03 AC2, ERD §2: archive every vehicle of a deleted customer and clear its
 * VIN and registration. Call it after lockForOwnerDeletion and the BR-41 check, in the
 * same transaction. Past bookings and invoices keep their registration snapshot (AC3).
 * @param {string} ownerId the customer, from the session
 * @param {{ db: import('pg').PoolClient }} options the caller's transaction client
 */
export async function archiveForOwnerDeletion(ownerId, { db } = {}) {
  if (!db) throw new TypeError('archiveForOwnerDeletion needs a transaction client (db)');
  if (typeof ownerId !== 'string' || !UUID_PATTERN.test(ownerId)) {
    throw new TypeError('ownerId must be a UUID');
  }
  await repo.archiveAndClearByOwner(ownerId, db);
}
