// T-22.2: BR-31 capacity checks and BR-41 deletion blockers against the migrated
// garage_test database. Every fixture is created inside a transaction that is
// rolled back, even on failure, so nothing is left behind.
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { after, before, describe, test } from 'node:test';
import { pool, withTransaction, closePool } from '../../../shared/db.js';
import { customerBlockers, hasActiveBookingsAffecting } from '../index.js';

// Bays and dates of their own, so these tests never wait on other test files.
const BAY = 22201;
const OTHER_BAY = 22202;
const MONDAY = '2099-03-02'; // winter, so London time = UTC
const TUESDAY = '2099-03-03';
const WEEKDAYS = [1, 2, 3, 4, 5];

before(async () => {
  const { rows } = await pool.query('SELECT current_database() AS name');
  assert.equal(rows[0].name, 'garage_test', 'Booking tests require the garage_test database');
});

after(() => closePool());

async function createFixture(db) {
  await db.query(
    `INSERT INTO garage_config (id, time_zone, operating_days, opening_time, closing_time,
       horizon_days, deposit_percent, self_cancel_minutes, max_active_bookings,
       max_checkout_holds, no_show_grace_minutes)
     VALUES (1, 'Europe/London', 'MON-FRI', '09:00', '17:00', 60, 10, 120, 2, 1, 30)
     ON CONFLICT (id) DO UPDATE SET time_zone = 'Europe/London'`,
  );
  const customerId = randomUUID();
  const otherCustomerId = randomUUID();
  const technicianId = randomUUID();
  const serviceId = randomUUID();
  await db.query(
    `INSERT INTO app_user (id, email, role)
     VALUES ($1::uuid, $1::text || '@test.invalid', 'CUSTOMER'), ($2::uuid, $2::text || '@test.invalid', 'CUSTOMER'),
            ($3::uuid, $3::text || '@test.invalid', 'TECHNICIAN')`,
    [customerId, otherCustomerId, technicianId],
  );
  await db.query(
    `INSERT INTO customer_profile (user_id, full_name, phone_number)
     VALUES ($1, 'T22.2 Customer', '+447700900000'), ($2, 'T22.2 Other', '+447700900001')`,
    [customerId, otherCustomerId],
  );
  await db.query(`INSERT INTO staff_profile (user_id, full_name) VALUES ($1, 'T22.2 Tech')`, [
    technicianId,
  ]);
  await db.query(
    `INSERT INTO service_type (id, name, duration_minutes, price_pence)
     VALUES ($1::uuid, 'T22.2-' || $1::text, 60, 10000)`,
    [serviceId],
  );
  await db.query('INSERT INTO bay (bay_number) VALUES ($1), ($2) ON CONFLICT DO NOTHING', [
    BAY,
    OTHER_BAY,
  ]);

  const vehicles = new Map();
  async function vehicleFor(ownerId) {
    if (!vehicles.has(ownerId)) {
      const id = randomUUID();
      await db.query(
        `INSERT INTO vehicle (id, owner_id, registration_number, make, model, manufacture_year, fuel_type)
         VALUES ($1, $2, $3, 'Ford', 'Focus', 2020, 'PETROL')`,
        [id, ownerId, `T22${vehicles.size}${ownerId.slice(0, 3)}`.toUpperCase()],
      );
      vehicles.set(ownerId, id);
    }
    return vehicles.get(ownerId);
  }

  /**
   * One booking, 60 minutes. Defaults: CONFIRMED, bay BAY, Monday 10:00 London.
   * expiry: 'live' or 'lapsed' sets a checkout hold's expires_at around now.
   */
  async function book({
    day = MONDAY,
    start = '10:00',
    bay = BAY,
    status = 'CONFIRMED',
    expiry = null,
    owner = customerId,
    balanceStatus = 'DEPOSIT_PAID',
  } = {}) {
    await db.query('INSERT INTO calendar_day (day) VALUES ($1) ON CONFLICT DO NOTHING', [day]);
    const startAt = `${day}T${start}:00Z`;
    await db.query(
      `INSERT INTO booking (
         id, customer_id, vehicle_id, created_by, service_type_id,
         service_name_snapshot, duration_minutes_snapshot, price_pence_snapshot,
         deposit_pence, balance_pence, registration_snapshot, day, start_at, end_at,
         bay_number, technician_id, status, balance_status, expires_at
       ) VALUES (
         $1, $2, $3, $2, $4, 'T22.2 Service', 60, 10000, 2000, 8000, 'T22REG', $5,
         $6::timestamptz, $6::timestamptz + interval '60 minutes', $7, $8, $9, $10,
         CASE $11::text
           WHEN 'live' THEN now() + interval '1 minute'
           WHEN 'lapsed' THEN now() - interval '1 minute'
           ELSE NULL
         END
       )`,
      [
        randomUUID(),
        owner,
        await vehicleFor(owner),
        serviceId,
        day,
        startAt,
        bay,
        technicianId,
        status,
        balanceStatus,
        expiry,
      ],
    );
  }

  return { customerId, otherCustomerId, book };
}

async function withRolledBackFixture(run) {
  const rollback = new Error('Roll back the test fixture');
  try {
    await withTransaction(async (db) => {
      await run(db, await createFixture(db));
      throw rollback;
    });
  } catch (error) {
    if (error !== rollback) throw error;
  }
}

const hours = (openingTime, closingTime, operatingWeekdays = WEEKDAYS) => ({
  openingTime,
  closingTime,
  operatingWeekdays,
});

describe('T-22.2: arguments and transactions are checked before any query', () => {
  const refusingDb = Object.freeze({
    query() {
      throw new Error('No query may run for a refused call');
    },
  });

  test('outside withTransaction() both guards refuse', async () => {
    await assert.rejects(
      hasActiveBookingsAffecting({ day: MONDAY }, { db: refusingDb }),
      /needs the client from withTransaction/,
    );
    await assert.rejects(
      customerBlockers(randomUUID(), { db: refusingDb }),
      /needs the client from withTransaction/,
    );
  });

  test('a malformed change or customer ID is refused', async () => {
    const bad = [
      {},
      { day: MONDAY, bayNumber: BAY },
      { day: '2099-02-30' },
      { day: '02/03/2099' },
      { bayNumber: 0 },
      { bayNumber: '1' },
      hours('17:00', '09:00'),
      hours('9:00', '17:00'),
      hours('09:00', '24:00'),
      hours('09:00', '17:00', []),
      hours('09:00', '17:00', [0, 1]),
      hours('09:00', '17:00', [1, 1]),
      { openingTime: '09:00', closingTime: '17:00' },
    ];
    await withTransaction(async (db) => {
      for (const change of bad) {
        await assert.rejects(
          hasActiveBookingsAffecting(change, { db }),
          TypeError,
          JSON.stringify(change),
        );
      }
      await assert.rejects(customerBlockers('not-a-uuid', { db }), TypeError);
    });
  });
});

describe('T-22.2 / BR-31: hasActiveBookingsAffecting', () => {
  test('closing a day is blocked only by an active booking on that day', () =>
    withRolledBackFixture(async (db, { book }) => {
      assert.equal(await hasActiveBookingsAffecting({ day: MONDAY }, { db }), false);
      await book({ status: 'COMPLETED' });
      await book({ status: 'CUSTOMER_CANCELLED', start: '12:00' });
      await book({ status: 'PENDING_PAYMENT', expiry: 'lapsed', start: '14:00' });
      assert.equal(await hasActiveBookingsAffecting({ day: MONDAY }, { db }), false);

      await book({ status: 'PENDING_PAYMENT', expiry: 'live', start: '15:00' });
      assert.equal(await hasActiveBookingsAffecting({ day: MONDAY }, { db }), true, 'live hold');
      assert.equal(await hasActiveBookingsAffecting({ day: TUESDAY }, { db }), false);
    }));

  test('retiring a bay is blocked only by an active booking in that bay', () =>
    withRolledBackFixture(async (db, { book }) => {
      await book({ status: 'REASSIGNMENT_REQUIRED' });
      assert.equal(await hasActiveBookingsAffecting({ bayNumber: BAY }, { db }), true);
      assert.equal(await hasActiveBookingsAffecting({ bayNumber: OTHER_BAY }, { db }), false);
    }));

  test('new opening hours are blocked by a booking outside them or on a dropped weekday', () =>
    withRolledBackFixture(async (db, { book }) => {
      await book(); // Monday 10:00–11:00 London
      const check = (change) => hasActiveBookingsAffecting(change, { db });

      assert.equal(await check(hours('09:00', '17:00')), false, 'unchanged');
      assert.equal(await check(hours('10:00', '11:00')), false, 'fits exactly');
      assert.equal(await check(hours('10:30', '17:00')), true, 'opens after it starts');
      assert.equal(await check(hours('09:00', '10:30')), true, 'closes before it ends');
      assert.equal(await check(hours('09:00', '17:00', [2, 3, 4, 5])), true, 'Monday dropped');
    }));

  test('opening hours are read in the garage time zone (CFG-01)', () =>
    withRolledBackFixture(async (db, { book }) => {
      // 13 July is British Summer Time: 09:00 UTC is 10:00 in London.
      await book({ day: '2099-07-13', start: '09:00' });
      const check = (change) => hasActiveBookingsAffecting(change, { db });
      assert.equal(await check(hours('10:00', '17:00')), false, '10:00 London fits');
      assert.equal(await check(hours('10:30', '17:00')), true);
    }));

  test('a booking that has already ended does not block a change', () =>
    withRolledBackFixture(async (db, { book }) => {
      await book({ day: '2020-01-06' }); // a past Monday, still CONFIRMED
      assert.equal(await hasActiveBookingsAffecting({ bayNumber: BAY }, { db }), false);
      assert.equal(await hasActiveBookingsAffecting({ day: '2020-01-06' }, { db }), false);
      const dropMonday = hours('09:00', '17:00', [2, 3, 4, 5]);
      assert.equal(await hasActiveBookingsAffecting(dropMonday, { db }), false);
    }));

  test('without garage_config the hours check fails instead of answering no', async () => {
    await withTransaction(async (db) => {
      const counting = {
        async query() {
          return { rows: [{ configured: false, found: false }] };
        },
      };
      void db; // keeps the shared transaction open for the guard
      await assert.rejects(
        hasActiveBookingsAffecting(hours('09:00', '17:00'), { db: counting }),
        /garage_config row is missing/,
      );
    });
  });
});

describe('T-22.2 / BR-41: customerBlockers', () => {
  test('T-57.3: a completed job awaiting its charge blocks deletion until settled', () =>
    withRolledBackFixture(async (db, { customerId, book }) => {
      await book({ status: 'COMPLETED', balanceStatus: 'DEPOSIT_PAID' });
      assert.equal((await customerBlockers(customerId, { db })).hasOutstandingBalance, true);
      await db.query("UPDATE booking SET balance_status = 'SETTLED' WHERE customer_id = $1", [customerId]);
      assert.equal((await customerBlockers(customerId, { db })).hasOutstandingBalance, false);
    }));

  test('a customer with nothing active and nothing owed is not blocked', () =>
    withRolledBackFixture(async (db, { customerId }) => {
      assert.deepEqual(await customerBlockers(customerId, { db }), {
        hasActiveBookings: false,
        hasOutstandingBalance: false,
      });
    }));

  test('an active booking blocks deletion; a finished one does not', () =>
    withRolledBackFixture(async (db, { customerId, book }) => {
      await book({ status: 'COMPLETED', balanceStatus: 'SETTLED', start: '09:00' });
      assert.equal((await customerBlockers(customerId, { db })).hasActiveBookings, false);
      await book({ status: 'PENDING_PAYMENT', expiry: 'live', balanceStatus: 'AWAITING_DEPOSIT' });
      assert.equal((await customerBlockers(customerId, { db })).hasActiveBookings, true);
    }));

  test('an outstanding balance blocks deletion whatever the booking state', () =>
    withRolledBackFixture(async (db, { customerId, otherCustomerId, book }) => {
      await book({ status: 'COMPLETED', balanceStatus: 'OUTSTANDING' });
      assert.deepEqual(await customerBlockers(customerId, { db }), {
        hasActiveBookings: false,
        hasOutstandingBalance: true,
      });
      assert.deepEqual(await customerBlockers(otherCustomerId, { db }), {
        hasActiveBookings: false,
        hasOutstandingBalance: false,
      });
    }));
});
