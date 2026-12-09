/** @typedef {import('pg').Pool | import('pg').PoolClient} Database */

const VEHICLE_COLUMNS = `id, owner_id, registration_number, make, model,
  manufacture_year, fuel_type, transmission, last_known_mileage, vin,
  created_at, updated_at, archived_at`;

function toVehicle(row) {
  if (!row) return undefined;
  return {
    id: row.id,
    ownerId: row.owner_id,
    registrationNumber: row.registration_number,
    make: row.make,
    model: row.model,
    manufactureYear: row.manufacture_year,
    fuelType: row.fuel_type,
    transmission: row.transmission,
    mileage: row.last_known_mileage,
    vin: row.vin,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    archivedAt: row.archived_at,
  };
}

function requireDatabase(db) {
  if (!db || typeof db.query !== 'function') {
    throw new TypeError('A shared database adapter must be injected');
  }
  return db;
}

/** Create the vehicle repository against the shared #33 database adapter. */
export function createVehicleRepository({ db }) {
  const database = requireDatabase(db);
  const use = (transactionDb) => transactionDb ?? database;

  return {
    async listActiveByOwner(ownerId, transactionDb) {
      const { rows } = await use(transactionDb).query(
        `SELECT ${VEHICLE_COLUMNS} FROM vehicle
         WHERE owner_id = $1 AND archived_at IS NULL
         ORDER BY created_at DESC`,
        [ownerId],
      );
      return rows.map(toVehicle);
    },

    async findById(id, transactionDb) {
      const { rows } = await use(transactionDb).query(
        `SELECT ${VEHICLE_COLUMNS} FROM vehicle WHERE id = $1`,
        [id],
      );
      return toVehicle(rows[0]);
    },

    async findByIdForUpdate(id, transactionDb) {
      const connection = requireDatabase(transactionDb ?? database);
      const { rows } = await connection.query(
        `SELECT ${VEHICLE_COLUMNS} FROM vehicle WHERE id = $1 FOR UPDATE`,
        [id],
      );
      return toVehicle(rows[0]);
    },

    async insert(vehicle, transactionDb) {
      const { rows } = await use(transactionDb).query(
        `INSERT INTO vehicle
          (owner_id, registration_number, make, model, manufacture_year,
           fuel_type, transmission, last_known_mileage, vin)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)
         RETURNING ${VEHICLE_COLUMNS}`,
        [
          vehicle.ownerId,
          vehicle.registrationNumber,
          vehicle.make,
          vehicle.model,
          vehicle.manufactureYear,
          vehicle.fuelType,
          vehicle.transmission ?? null,
          vehicle.mileage ?? null,
          vehicle.vin ?? null,
        ],
      );
      return toVehicle(rows[0]);
    },

    async update(id, vehicle, transactionDb) {
      const { rows } = await use(transactionDb).query(
        `UPDATE vehicle
         SET registration_number = $2, make = $3, model = $4,
             manufacture_year = $5, fuel_type = $6, transmission = $7,
             last_known_mileage = $8, vin = $9, updated_at = now()
         WHERE id = $1 AND archived_at IS NULL
         RETURNING ${VEHICLE_COLUMNS}`,
        [
          id,
          vehicle.registrationNumber,
          vehicle.make,
          vehicle.model,
          vehicle.manufactureYear,
          vehicle.fuelType,
          vehicle.transmission ?? null,
          vehicle.mileage ?? null,
          vehicle.vin ?? null,
        ],
      );
      return toVehicle(rows[0]);
    },

    async archive(id, transactionDb) {
      const { rows } = await use(transactionDb).query(
        `UPDATE vehicle
         SET archived_at = now(), updated_at = now()
         WHERE id = $1 AND archived_at IS NULL
         RETURNING ${VEHICLE_COLUMNS}`,
        [id],
      );
      return toVehicle(rows[0]);
    },
  };
}

export { toVehicle };
