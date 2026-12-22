// T-40, BR-11, D-01: booked minutes per technician on a date. Real PostgreSQL on the
// migrated test database; every fixture lives in a transaction that is rolled back.
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { after, before, test } from 'node:test';

import { closePool, pool, withTransaction } from '../../../shared/db.js';
import { technicianMinutesOnDay } from '../repository.js';

const DAY = '2099-02-03';
const NEXT_DAY = '2099-02-04';
const BAY = 40001;

before(async () => {
  const { rows } = await pool.query('SELECT current_database() AS name');
  assert.equal(rows[0].name, 'garage_test', 'Booking tests require the garage_test database');
});

after(() => closePool());

/** Runs `check` against a fixture garage with two technicians, then rolls everything back. */
async function withFixture(check) {
  const rollback = new Error('roll back');
  const ids = {
    customer: randomUUID(),
    vehicle: randomUUID(),
    service: randomUUID(),
    techA: randomUUID(),
    techB: randomUUID(),
  };
  try {
    await withTransaction(async (db) => {
      await db.query(
        `INSERT INTO app_user (id, email, role) VALUES
           ($1::uuid, $1::text || '@test.invalid', 'CUSTOMER'),
           ($2::uuid, $2::text || '@test.invalid', 'TECHNICIAN'),
           ($3::uuid, $3::text || '@test.invalid', 'TECHNICIAN')`,
        [ids.customer, ids.techA, ids.techB],
      );
      await db.query(
        `INSERT INTO customer_profile (user_id, full_name, phone_number)
         VALUES ($1, 'T40 Customer', '+447700900000')`,
        [ids.customer],
      );
      await db.query(
        `INSERT INTO staff_profile (user_id, full_name) VALUES ($1, 'T40 A'), ($2, 'T40 B')`,
        [ids.techA, ids.techB],
      );
      await db.query(
        `INSERT INTO vehicle (id, owner_id, registration_number, make, model, manufacture_year, fuel_type)
         VALUES ($1, $2, 'T40WL', 'Ford', 'Focus', 2020, 'PETROL')`,
        [ids.vehicle, ids.customer],
      );
      await db.query(
        `INSERT INTO service_type (id, name, duration_minutes, price_pence)
         VALUES ($1, $2, 60, 10000)`,
        [ids.service, `T40-${ids.service}`],
      );
      await db.query('INSERT INTO bay (bay_number) VALUES ($1) ON CONFLICT DO NOTHING', [BAY]);
      await db.query('INSERT INTO calendar_day (day) VALUES ($1), ($2) ON CONFLICT DO NOTHING', [
        DAY,
        NEXT_DAY,
      ]);

      /** A booking for `technician` on `day` at `hour` UTC lasting `minutes`. */
      async function add({ technician, day = DAY, hour, minutes, status = 'CONFIRMED', expiry }) {
        await db.query(
          `INSERT INTO booking (customer_id, vehicle_id, created_by, service_type_id,
             service_name_snapshot, duration_minutes_snapshot, price_pence_snapshot,
             deposit_pence, balance_pence, registration_snapshot, day, start_at, end_at,
             bay_number, technician_id, status, expires_at)
           VALUES ($1, $2, $1, $3, 'T40', $4, 10000, 1000, 9000, 'T40WL', $5,
             $5::date + make_interval(hours => $6), $5::date + make_interval(hours => $6, mins => $4),
             $7, $8, $9,
             CASE $10::text WHEN 'live' THEN now() + interval '1 minute'
                            WHEN 'lapsed' THEN now() - interval '1 minute' END)`,
          [
            ids.customer,
            ids.vehicle,
            ids.service,
            minutes,
            day,
            hour,
            BAY,
            technician,
            status,
            expiry ?? null,
          ],
        );
      }

      await check(db, { ...ids, add });
      throw rollback;
    });
  } catch (err) {
    if (err !== rollback) throw err;
  }
}

test('BR-11, D-01: minutes are summed per technician for the date', async () => {
  await withFixture(async (db, { techA, techB, add }) => {
    await add({ technician: techA, hour: 9, minutes: 180 });
    await add({ technician: techB, hour: 12, minutes: 60, status: 'REASSIGNMENT_REQUIRED' });
    await add({ technician: techB, hour: 13, minutes: 60 });
    const minutes = await technicianMinutesOnDay(DAY, db);
    assert.equal(minutes.get(techA), 180);
    assert.equal(minutes.get(techB), 120);
  });
});

test('BR-11, BR-04 (decision 21 Dec 2026): an unexpired hold counts; a lapsed one does not', async () => {
  await withFixture(async (db, { techA, techB, add }) => {
    await add({
      technician: techA,
      hour: 9,
      minutes: 60,
      status: 'PENDING_PAYMENT',
      expiry: 'live',
    });
    await add({
      technician: techB,
      hour: 9,
      minutes: 60,
      status: 'PENDING_PAYMENT',
      expiry: 'lapsed',
    });
    const minutes = await technicianMinutesOnDay(DAY, db);
    assert.equal(minutes.get(techA), 60);
    assert.equal(minutes.has(techB), false);
  });
});

test('BR-11: finished, cancelled and expired bookings, and other dates, do not count', async () => {
  await withFixture(async (db, { techA, add }) => {
    const statuses = [
      'COMPLETED',
      'NO_SHOW',
      'CUSTOMER_CANCELLED',
      'CANCELLED_ADMIN',
      'EXPIRED',
      'UNRESOLVED',
    ];
    for (const [i, status] of statuses.entries()) {
      await add({ technician: techA, hour: 8 + i, minutes: 60, status });
    }
    await add({ technician: techA, day: NEXT_DAY, hour: 9, minutes: 60 });
    const minutes = await technicianMinutesOnDay(DAY, db);
    assert.equal(minutes.size, 0);
  });
});
