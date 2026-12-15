// Real PostgreSQL checks against the migrated CI database only. Every fixture
// and booking is created inside a transaction that is rolled back, even on failure.
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { after, before, test } from 'node:test';
import { pool, withTransaction, closePool } from '../../../shared/db.js';
import { hasActiveBookingForVehicle } from '../index.js';

before(async () => {
  const { rows } = await pool.query('SELECT current_database() AS name');
  assert.equal(
    rows[0].name,
    'garage_test',
    'Booking tests require the isolated garage_test database',
  );
});

after(() => closePool());

async function createFixture(db) {
  const customerId = randomUUID();
  const technicianId = randomUUID();
  const vehicleId = randomUUID();
  const otherVehicleId = randomUUID();
  const serviceId = randomUUID();
  const bayNumber = 22001;
  const day = '2099-01-05';

  await db.query(
    `INSERT INTO app_user (id, email, role)
     VALUES ($1, $2, 'CUSTOMER'), ($3, $4, 'TECHNICIAN')`,
    [customerId, `${customerId}@test.invalid`, technicianId, `${technicianId}@test.invalid`],
  );
  await db.query(
    `INSERT INTO customer_profile (user_id, full_name, phone_number)
     VALUES ($1, 'T22 Test Customer', '+447700900000')`,
    [customerId],
  );
  await db.query(
    `INSERT INTO staff_profile (user_id, full_name) VALUES ($1, 'T22 Test Technician')`,
    [technicianId],
  );
  await db.query(
    `INSERT INTO vehicle (id, owner_id, registration_number, make, model, manufacture_year, fuel_type)
     VALUES ($1, $3, 'T22A1', 'Ford', 'Focus', 2020, 'PETROL'),
            ($2, $3, 'T22B2', 'Ford', 'Fiesta', 2020, 'PETROL')`,
    [vehicleId, otherVehicleId, customerId],
  );
  await db.query(
    `INSERT INTO service_type (id, name, duration_minutes, price_pence)
     VALUES ($1, $2, 60, 10000)`,
    [serviceId, `T22-${serviceId}`],
  );
  await db.query('INSERT INTO bay (bay_number) VALUES ($1) ON CONFLICT DO NOTHING', [bayNumber]);
  await db.query('INSERT INTO calendar_day (day) VALUES ($1) ON CONFLICT DO NOTHING', [day]);

  async function addBooking(status, expiry = 'none', bookedVehicleId = vehicleId) {
    await db.query(
      `INSERT INTO booking (
         id, customer_id, vehicle_id, created_by, service_type_id,
         service_name_snapshot, duration_minutes_snapshot, price_pence_snapshot,
         deposit_pence, balance_pence, registration_snapshot, day, start_at, end_at,
         bay_number, technician_id, status, expires_at
       ) VALUES (
         $1, $2, $3, $2, $4, 'T22 Test Service', 60, 10000, 2000, 8000,
         $5, $6, '2099-01-05T09:00:00Z', '2099-01-05T10:00:00Z', $7, $8, $9,
         CASE $10::text
           WHEN 'live' THEN now() + interval '1 minute'
           WHEN 'lapsed' THEN now() - interval '1 minute'
           WHEN 'boundary' THEN now()
           ELSE NULL
         END
       )`,
      [
        randomUUID(),
        customerId,
        bookedVehicleId,
        serviceId,
        bookedVehicleId === vehicleId ? 'T22A1' : 'T22B2',
        day,
        bayNumber,
        technicianId,
        status,
        expiry,
      ],
    );
  }

  return { vehicleId, otherVehicleId, addBooking };
}

async function withRolledBackFixture(run) {
  const rollback = new Error('Roll back the test fixture');
  let vehicleId;
  try {
    await withTransaction(async (db) => {
      const fixture = await createFixture(db);
      vehicleId = fixture.vehicleId;
      await run(db, fixture);
      // Force rollback on the successful path too; assertion/SQL failures are
      // rolled back by the same shared wrapper and are rethrown below.
      throw rollback;
    });
  } catch (error) {
    if (error !== rollback) throw error;
  }
  const { rows } = await pool.query(
    'SELECT EXISTS (SELECT 1 FROM vehicle WHERE id = $1) AS found',
    [vehicleId],
  );
  assert.equal(rows[0].found, false, 'The test fixture must not survive rollback');
}

test('T-22.1 / BR-43: a vehicle with no bookings is not blocked', async () => {
  await withRolledBackFixture(async (db, { vehicleId }) => {
    assert.equal(await hasActiveBookingForVehicle(vehicleId, { db }), false);
  });
});

const states = [
  ['CONFIRMED', 'none', true],
  ['REASSIGNMENT_REQUIRED', 'none', true],
  ['PENDING_PAYMENT', 'live', true],
  ['PENDING_PAYMENT', 'lapsed', false],
  ['PENDING_PAYMENT', 'boundary', false],
  ['COMPLETED', 'none', false],
  ['CUSTOMER_CANCELLED', 'none', false],
  ['CANCELLED_ADMIN', 'none', false],
  ['NO_SHOW', 'none', false],
  ['EXPIRED', 'none', false],
  ['UNRESOLVED', 'none', false],
];

for (const [status, expiry, expected] of states) {
  test(`T-22.1 / BR-04/45: ${status} (${expiry}) blocks archiving = ${expected}`, async () => {
    await withRolledBackFixture(async (db, { vehicleId, addBooking }) => {
      await addBooking(status, expiry);
      // Reads the uncommitted row through the supplied transaction client.
      assert.equal(await hasActiveBookingForVehicle(vehicleId, { db }), expected);
    });
  });
}

test('T-22.1 / BR-43: active bookings are checked against the specific vehicle', async () => {
  await withRolledBackFixture(async (db, { vehicleId, otherVehicleId, addBooking }) => {
    await addBooking('CONFIRMED', 'none', otherVehicleId);
    assert.equal(await hasActiveBookingForVehicle(vehicleId, { db }), false);
    assert.equal(await hasActiveBookingForVehicle(otherVehicleId, { db }), true);
  });
});
