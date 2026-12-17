// T95.1 staff vehicle reads use real PostgreSQL fixtures. Every fixture is
// created in a transaction that is rolled back, and the suite refuses non-test
// databases.
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { after, before, test } from 'node:test';
import { closePool, pool, withTransaction } from '../../../shared/db.js';
import { getForStaff } from '../index.js';

before(async () => {
  assert.equal(process.env.NODE_ENV, 'test', 'Staff vehicle tests require NODE_ENV=test');
  const { rows } = await pool.query('SELECT current_database() AS name');
  assert.equal(
    rows[0].name,
    'garage_test',
    'Staff vehicle tests require the isolated garage_test database',
  );
});

after(() => closePool());

async function createFixture(db) {
  const ownerId = randomUUID();
  const vehicleId = randomUUID();
  const archivedVehicleId = randomUUID();
  const unknownVehicleId = randomUUID();

  await db.query(
    `INSERT INTO app_user (id, email, role)
     VALUES ($1, $2, 'CUSTOMER')`,
    [ownerId, `${ownerId}@test.invalid`],
  );
  await db.query(
    `INSERT INTO customer_profile (user_id, full_name, phone_number)
     VALUES ($1, 'T95.1 Vehicle Owner', '+447700900000')`,
    [ownerId],
  );
  await db.query(
    `INSERT INTO vehicle (
       id, owner_id, registration_number, make, model, manufacture_year,
       fuel_type, transmission, last_known_mileage, vin, archived_at
     ) VALUES
       ($1, $4, 'T951A1', 'Ford', 'Focus', 2020, 'HYBRID', 'AUTOMATIC', 42000,
        'WF0XXXTTT95100001', NULL),
       ($2, $4, 'T951A2', 'Vauxhall', 'Corsa', 2018, 'DIESEL', NULL, NULL,
        NULL, now())`,
    [vehicleId, archivedVehicleId, unknownVehicleId, ownerId],
  );

  return { ownerId, vehicleId, archivedVehicleId, unknownVehicleId };
}

async function withRolledBackFixture(run) {
  const rollback = new Error('Roll back the T95.1 vehicle fixture');
  try {
    await withTransaction(async (db) => {
      const fixture = await createFixture(db);
      await run(db, fixture);
      throw rollback;
    });
  } catch (error) {
    if (error !== rollback) throw error;
  }
}

test('T95.1 vehicles: existing vehicle details are returned', () =>
  withRolledBackFixture(async (db, { vehicleId }) => {
    assert.deepEqual(await getForStaff(vehicleId, { db }), {
      id: vehicleId,
      registrationNumber: 'T951A1',
      make: 'Ford',
      model: 'Focus',
      manufactureYear: 2020,
      fuelType: 'HYBRID',
      transmission: 'AUTOMATIC',
      mileage: 42000,
      vin: 'WF0XXXTTT95100001',
    });
  }));

test('T95.1 vehicles: fuel type is included', () =>
  withRolledBackFixture(async (db, { vehicleId }) => {
    assert.equal((await getForStaff(vehicleId, { db })).fuelType, 'HYBRID');
  }));

test('T95.1 vehicles: malformed identifiers are rejected before SQL', async () => {
  const db = {
    query: async () => {
      throw new Error('malformed ID must not query');
    },
  };
  for (const value of ['not-a-vehicle', '', '   ', null, 42]) {
    await assert.rejects(getForStaff(value, { db }), TypeError);
  }
});

test('T95.1 vehicles: unknown identifiers return undefined', () =>
  withRolledBackFixture(async (db, { unknownVehicleId }) => {
    assert.equal(await getForStaff(unknownVehicleId, { db }), undefined);
  }));

test('T95.1 vehicles: archived identifiers remain readable for historical views', () =>
  withRolledBackFixture(async (db, { archivedVehicleId }) => {
    const vehicle = await getForStaff(archivedVehicleId, { db });
    assert.equal(vehicle.registrationNumber, 'T951A2');
    assert.equal(vehicle.fuelType, 'DIESEL');
  }));

test('T95.1 vehicles: unrelated customer and archive fields are excluded', async () => {
  const db = {
    async query() {
      return {
        rows: [
          {
            id: '00000000-0000-4000-8000-000000000095',
            registration_number: 'T951X1',
            make: 'Ford',
            model: 'Focus',
            manufacture_year: 2020,
            fuel_type: 'PETROL',
            transmission: null,
            last_known_mileage: null,
            vin: null,
            owner_id: 'must-not-return',
            archived_at: new Date(),
          },
        ],
      };
    },
  };
  assert.deepEqual(await getForStaff('00000000-0000-4000-8000-000000000095', { db }), {
    id: '00000000-0000-4000-8000-000000000095',
    registrationNumber: 'T951X1',
    make: 'Ford',
    model: 'Focus',
    manufactureYear: 2020,
    fuelType: 'PETROL',
    transmission: null,
    mileage: null,
    vin: null,
  });
});

test('T95.1 vehicles: the supplied transaction client is used', () =>
  withRolledBackFixture(async (db, { vehicleId }) => {
    assert.equal((await getForStaff(vehicleId, { db })).id, vehicleId);
  }));

test('T95.1 vehicles: database errors propagate', async () => {
  const failure = new Error('synthetic vehicle database failure');
  const db = {
    query: async () => {
      throw failure;
    },
  };
  await assert.rejects(
    getForStaff('00000000-0000-4000-8000-000000000095', { db }),
    (error) => error === failure,
  );
});
