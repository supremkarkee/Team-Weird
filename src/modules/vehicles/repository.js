// SQL only (CONTRIBUTING 3). Every function takes an optional `db` so a service
// can run it inside a transaction; otherwise it uses the shared pool.
import { pool } from '../../shared/db.js';

const COLUMNS = `id, owner_id, registration_number, make, model, manufacture_year,
  fuel_type, transmission, last_known_mileage, vin, archived_at`;
const STAFF_COLUMNS = `id, registration_number, make, model, manufacture_year,
  fuel_type, transmission, last_known_mileage, vin`;

const toVehicle = (r) =>
  r && {
    id: r.id,
    ownerId: r.owner_id,
    registrationNumber: r.registration_number,
    make: r.make,
    model: r.model,
    manufactureYear: r.manufacture_year,
    fuelType: r.fuel_type,
    transmission: r.transmission,
    mileage: r.last_known_mileage,
    vin: r.vin,
    archivedAt: r.archived_at,
  };

const toStaffVehicle = (r) =>
  r && {
    id: r.id,
    registrationNumber: r.registration_number,
    make: r.make,
    model: r.model,
    manufactureYear: r.manufacture_year,
    fuelType: r.fuel_type,
    transmission: r.transmission,
    mileage: r.last_known_mileage,
    vin: r.vin,
  };

export async function listActiveByOwner(ownerId, db = pool) {
  const { rows } = await db.query(
    `SELECT ${COLUMNS} FROM vehicle
     WHERE owner_id = $1 AND archived_at IS NULL
     ORDER BY created_at DESC`,
    [ownerId],
  );
  return rows.map(toVehicle);
}

export async function findById(id, db = pool) {
  const { rows } = await db.query(`SELECT ${COLUMNS} FROM vehicle WHERE id = $1`, [id]);
  return toVehicle(rows[0]);
}

/** Read vehicle details for authorised staff workflows, including history. */
export async function findForStaff(id, db = pool) {
  const { rows } = await db.query(`SELECT ${STAFF_COLUMNS} FROM vehicle WHERE id = $1`, [id]);
  return toStaffVehicle(rows[0]);
}

/** Locks the row until the transaction ends (BR-43: archive vs a new booking). */
export async function findByIdForUpdate(id, db) {
  const { rows } = await db.query(`SELECT ${COLUMNS} FROM vehicle WHERE id = $1 FOR UPDATE`, [id]);
  return toVehicle(rows[0]);
}

/**
 * T-43.2, BR-43: the lock booking creation takes. FOR SHARE lets several bookings for the
 * vehicle go ahead together, but waits for an archive (FOR UPDATE above), and an archive
 * waits for it, so the archived_at read here cannot change before the booking commits.
 */
export async function findByIdForShare(id, db) {
  const { rows } = await db.query(`SELECT ${COLUMNS} FROM vehicle WHERE id = $1 FOR SHARE`, [id]);
  return toVehicle(rows[0]);
}

export async function insert(v, db = pool) {
  const { rows } = await db.query(
    `INSERT INTO vehicle (owner_id, registration_number, make, model, manufacture_year,
       fuel_type, transmission, last_known_mileage, vin)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)
     RETURNING ${COLUMNS}`,
    [
      v.ownerId,
      v.registrationNumber,
      v.make,
      v.model,
      v.manufactureYear,
      v.fuelType,
      v.transmission ?? null,
      v.mileage ?? null,
      v.vin ?? null,
    ],
  );
  return toVehicle(rows[0]);
}

export async function update(id, v, db = pool) {
  const { rows } = await db.query(
    `UPDATE vehicle
     SET registration_number = $2, make = $3, model = $4, manufacture_year = $5,
         fuel_type = $6, transmission = $7, last_known_mileage = $8, vin = $9,
         updated_at = now()
     WHERE id = $1 AND archived_at IS NULL
     RETURNING ${COLUMNS}`,
    [
      id,
      v.registrationNumber,
      v.make,
      v.model,
      v.manufactureYear,
      v.fuelType,
      v.transmission ?? null,
      v.mileage ?? null,
      v.vin ?? null,
    ],
  );
  return toVehicle(rows[0]);
}

export async function archive(id, db = pool) {
  await db.query(
    `UPDATE vehicle SET archived_at = now(), updated_at = now()
     WHERE id = $1 AND archived_at IS NULL`,
    [id],
  );
}

/**
 * T-50.3, US-ACC-03: lock every vehicle of the customer, archived or not, in ID order.
 * FOR UPDATE waits for any booking being created for one of them (findByIdForShare), and
 * a booking started afterwards waits for the deletion and then sees the vehicle archived.
 */
export async function lockAllByOwner(ownerId, db) {
  await db.query('SELECT id FROM vehicle WHERE owner_id = $1 ORDER BY id FOR UPDATE', [ownerId]);
}

/**
 * ERD §2 on account deletion: archive every vehicle of the customer and clear its VIN and
 * registration (an already archived one too). Bookings and invoices keep their snapshot.
 */
export async function archiveAndClearByOwner(ownerId, db) {
  await db.query(
    `UPDATE vehicle
     SET archived_at = COALESCE(archived_at, now()), registration_number = NULL, vin = NULL,
         updated_at = now()
     WHERE owner_id = $1`,
    [ownerId],
  );
}
