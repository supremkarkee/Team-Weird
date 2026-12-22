// T-40: allocation inside the checkout transaction (F/C-1 transaction 1), against real
// PostgreSQL in a schema of this file's own (helpers/own-schema.js).
import assert from 'node:assert/strict';
import { after, before, beforeEach, describe, test } from 'node:test';

import { createOwnSchema } from './helpers/own-schema.js';

const TABLES = [
  'garage_config',
  'bay',
  'calendar_day',
  'technician_unavailability',
  'app_user',
  'staff_profile',
  'customer_profile',
  'vehicle',
  'booking',
  'audit_event',
];
const own = await createOwnSchema('t40_alloc', TABLES);

const { pool } = await import('../../../shared/db.js');
const { startCheckout } = await import('../service.js');
const { SlotTakenError } = await import('../allocation.js');

// Customers C1 to C3 each have one car. Technicians sort T1 < T2 by ID.
const C1 = '00000000-0000-4000-8000-0000000040c1';
const C2 = '00000000-0000-4000-8000-0000000040c2';
const C3 = '00000000-0000-4000-8000-0000000040c3';
const T1 = '00000000-0000-4000-8000-0000000040f1';
const T2 = '00000000-0000-4000-8000-0000000040f2';
const SERVICE = '11111111-1111-4111-8111-1111111140a1';
const carOf = (customer) => customer.replace('0000-4000-8000', '3333-4333-8333');
const asCustomer = (id) => Object.freeze({ id, role: 'CUSTOMER' });

before(async () => {
  const { rows } = await pool.query(`SELECT current_setting('search_path') AS path`);
  assert.equal(rows[0].path, own.schema);
});

after(async () => {
  await pool.end();
  await own.drop();
});

/** A fresh garage: 09:00–17:00 weekdays, a 60-minute service, `bays` and technicians T1, T2. */
async function garage({ bays = [1, 2] } = {}) {
  await pool.query(`TRUNCATE ${[...TABLES, 'service_type'].join(', ')}`);
  await pool.query(
    `INSERT INTO garage_config (time_zone, operating_days, opening_time, closing_time,
       horizon_days, deposit_percent, self_cancel_minutes, max_active_bookings,
       max_checkout_holds, no_show_grace_minutes)
     VALUES ('Europe/London', 'MON-FRI', '09:00', '17:00', 60, 10, 120, 2, 1, 30)`,
  );
  for (const n of bays) await pool.query('INSERT INTO bay (bay_number) VALUES ($1)', [n]);
  for (const [i, id] of [T1, T2].entries()) {
    await pool.query(
      `INSERT INTO app_user (id, email, role, status, email_verified_at)
       VALUES ($1, $2, 'TECHNICIAN', 'ACTIVE', now())`,
      [id, `t40-tech-${i}@test.invalid`],
    );
    await pool.query(`INSERT INTO staff_profile (user_id, full_name) VALUES ($1, $2)`, [
      id,
      `T40 Tech ${i}`,
    ]);
  }
  for (const [i, id] of [C1, C2, C3].entries()) {
    await pool.query(
      `INSERT INTO app_user (id, email, role, status, email_verified_at)
       VALUES ($1, $2, 'CUSTOMER', 'ACTIVE', now())`,
      [id, `t40-customer-${i}@test.invalid`],
    );
    await pool.query(
      `INSERT INTO vehicle (id, owner_id, registration_number, make, model, manufacture_year, fuel_type)
       VALUES ($1, $2, $3, 'Ford', 'Focus', 2020, 'PETROL')`,
      [carOf(id), id, `T40C${i}`],
    );
  }
  await pool.query(
    `INSERT INTO service_type (id, name, duration_minutes, price_pence, is_active)
     VALUES ($1, 'Full service', 60, 6000, true)`,
    [SERVICE],
  );
}

/** The first weekday in the window, by the database clock. */
async function weekday() {
  const { rows } = await pool.query(
    `SELECT to_char(d, 'YYYY-MM-DD') AS day
     FROM generate_series((now() AT TIME ZONE 'Europe/London')::date + 1,
                          (now() AT TIME ZONE 'Europe/London')::date + 7, interval '1 day') AS d
     WHERE EXTRACT(ISODOW FROM d) <= 5
     ORDER BY d LIMIT 1`,
  );
  return rows[0].day;
}

/** A CONFIRMED booking for C3 at `time` London, `minutes` long, on a given bay and technician. */
async function confirmed({ day, time, minutes = 60, bay, technician }) {
  await pool.query(
    `INSERT INTO booking (customer_id, vehicle_id, created_by, service_type_id,
       service_name_snapshot, duration_minutes_snapshot, price_pence_snapshot, deposit_pence,
       balance_pence, registration_snapshot, day, start_at, end_at, bay_number, technician_id,
       status, balance_status)
     VALUES ($1, $2, $1, $3, 'Full service', $4, 6000, 600, 5400, 'T40C2', $5,
       ($5::date + $6::time) AT TIME ZONE 'Europe/London',
       ($5::date + $6::time) AT TIME ZONE 'Europe/London' + make_interval(mins => $4),
       $7, $8, 'CONFIRMED', 'DEPOSIT_PAID')`,
    [C3, carOf(C3), SERVICE, minutes, day, time, bay, technician],
  );
}

const checkout = (customer, day, time, options) =>
  startCheckout(
    asCustomer(customer),
    { vehicleId: carOf(customer), serviceId: SERVICE, day, time },
    options,
  );

async function allocationOf(holdId) {
  const { rows } = await pool.query('SELECT bay_number, technician_id FROM booking WHERE id = $1', [
    holdId,
  ]);
  return { bay: rows[0].bay_number, technician: rows[0].technician_id };
}

describe('T-40 / BR-10, BR-11: what a checkout is given', () => {
  beforeEach(() => garage());

  test('BR-10: the hold gets the lowest-numbered bay free for the slot', async () => {
    const day = await weekday();
    await confirmed({ day, time: '10:00', bay: 1, technician: T1 });
    const hold = await checkout(C1, day, '10:00');
    assert.deepEqual(await allocationOf(hold.id), { bay: 2, technician: T2 });
  });

  test('BR-11, D-01: the hold goes to the technician with fewer booked minutes that day', async () => {
    const day = await weekday();
    // T1: one 180-minute job. T2: two 60-minute jobs. T2 has less work (D-01).
    await confirmed({ day, time: '13:00', minutes: 180, bay: 1, technician: T1 });
    await confirmed({ day, time: '09:00', bay: 1, technician: T2 });
    await confirmed({ day, time: '11:00', bay: 1, technician: T2 });
    const hold = await checkout(C1, day, '10:00', { random: () => assert.fail('no tie') });
    assert.equal((await allocationOf(hold.id)).technician, T2);
  });

  test("BR-11 (decision 21 Dec 2026): an open hold counts towards its technician's work", async () => {
    const day = await weekday();
    const first = await checkout(C1, day, '09:00', { random: () => 0 }); // tie → T1
    assert.equal((await allocationOf(first.id)).technician, T1);
    // T1 now has 60 minutes held, T2 none, so the next checkout goes to T2.
    const second = await checkout(C2, day, '11:00', { random: () => assert.fail('no tie') });
    assert.equal((await allocationOf(second.id)).technician, T2);
  });

  test('BR-06: a technician marked unavailable over the slot is never given the hold', async () => {
    const day = await weekday();
    await pool.query(
      `INSERT INTO technician_unavailability (technician_id, start_at, end_at, category, created_by)
       VALUES ($1, ($2::date + time '09:00') AT TIME ZONE 'Europe/London',
                   ($2::date + time '12:00') AT TIME ZONE 'Europe/London', 'LEAVE', $3)`,
      [T1, day, T2],
    );
    // Without the window, random 0 would pick T1 (the tie is sorted by ID).
    const hold = await checkout(C1, day, '10:00', { random: () => 0 });
    assert.equal((await allocationOf(hold.id)).technician, T2);
  });

  test('BR-11: a tie is broken by the injected random source', async () => {
    const day = await weekday();
    const low = await checkout(C1, day, '09:00', { random: () => 0 });
    assert.equal((await allocationOf(low.id)).technician, T1);

    await garage();
    const high = await checkout(C1, day, '09:00', { random: () => 0.99 });
    assert.equal((await allocationOf(high.id)).technician, T2);
  });
});

describe('T-40 / BR-12: bookings for the same date at the same moment', () => {
  /** Runs `rounds` rounds of two checkouts started together on separate connections. */
  async function race(rounds, setup, [a, b], check) {
    const day = await weekday();
    for (let round = 0; round < rounds; round += 1) {
      await garage(setup);
      const { rows } = await pool.query('SELECT count(*)::int AS n FROM calendar_day');
      assert.equal(rows[0].n, 0, 'no calendar_day row yet for the date');
      const results = await Promise.allSettled([
        checkout(a.customer, day, a.time),
        checkout(b.customer, day, b.time),
      ]);
      await check(results, round, day);
    }
  }

  test('BR-12: two checkouts for the last slot of a date with no calendar_day row: only one succeeds', async () => {
    await race(
      8,
      { bays: [1] },
      [
        { customer: C1, time: '10:00' },
        { customer: C2, time: '10:00' },
      ],
      async (results, round, day) => {
        const held = results.filter((r) => r.status === 'fulfilled');
        const lost = results.filter((r) => r.status === 'rejected');
        assert.equal(held.length, 1, `round ${round}: exactly one hold`);
        assert.ok(lost[0].reason instanceof SlotTakenError, String(lost[0].reason));

        const { rows } = await pool.query(
          `SELECT (SELECT count(*)::int FROM booking WHERE status = 'PENDING_PAYMENT') AS holds,
                  (SELECT count(*)::int FROM calendar_day WHERE day = $1) AS days`,
          [day],
        );
        assert.deepEqual(rows[0], { holds: 1, days: 1 }, `round ${round}`);
      },
    );
  });

  test('BR-12: two checkouts for the same slot with two bays both succeed, sharing nothing', async () => {
    await race(
      4,
      { bays: [1, 2] },
      [
        { customer: C1, time: '10:00' },
        { customer: C2, time: '10:00' },
      ],
      async (results, round) => {
        assert.deepEqual(
          results.map((r) => r.status),
          ['fulfilled', 'fulfilled'],
          `round ${round}`,
        );
        const [x, y] = await Promise.all(results.map((r) => allocationOf(r.value.id)));
        assert.notEqual(x.bay, y.bay, `round ${round}: different bays`);
        assert.notEqual(x.technician, y.technician, `round ${round}: different technicians`);
      },
    );
  });

  test('BR-12: two checkouts for different times on the same date both succeed', async () => {
    await race(
      4,
      { bays: [1] },
      [
        { customer: C1, time: '09:00' },
        { customer: C2, time: '11:00' },
      ],
      async (results, round) => {
        assert.deepEqual(
          results.map((r) => r.status),
          ['fulfilled', 'fulfilled'],
          `round ${round}`,
        );
      },
    );
  });
});
