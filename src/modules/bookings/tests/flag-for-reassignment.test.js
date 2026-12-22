// T-94: flagForReassignment (US-BK-11 AC2, US-BK-18; BR-32 to BR-34; F/C-3), against
// real PostgreSQL in a schema of this file's own (helpers/own-schema.js), so the race
// test can use several connections.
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
const own = await createOwnSchema('t94_flag', TABLES);

const { pool, withTransaction } = await import('../../../shared/db.js');
const { flagForReassignment } = await import('../admin-actions.js');
const bookings = await import('../index.js');
const { startCheckout } = await import('../service.js');
const { SlotTakenError } = await import('../allocation.js');
const { ForbiddenError, ValidationError } = await import('../../../shared/errors.js');

// T1 is the technician who becomes unavailable. IDs sort T1 < T2 < T3.
const T1 = '00000000-0000-4000-8000-0000000094f1';
const T2 = '00000000-0000-4000-8000-0000000094f2';
const T3 = '00000000-0000-4000-8000-0000000094f3';
const C1 = '00000000-0000-4000-8000-0000000094c1';
const C2 = '00000000-0000-4000-8000-0000000094c2';
const ADMIN = '00000000-0000-4000-8000-0000000094a1';
const SERVICE = '11111111-1111-4111-8111-1111111194a1';
const carOf = (customer) => customer.replace('0000-4000-8000', '3333-4333-8333');
const GARAGE_ADMIN = Object.freeze({ id: ADMIN, role: 'GARAGE_ADMIN' });
const TECH_ADMIN = Object.freeze({ id: ADMIN, role: 'TECH_ADMIN' });

before(async () => {
  const { rows } = await pool.query(`SELECT current_setting('search_path') AS path`);
  assert.equal(rows[0].path, own.schema);
});

after(async () => {
  await pool.end();
  await own.drop();
});

/** 09:00–17:00 weekdays, three bays, technicians T1 to T3, customers C1 and C2. */
async function garage({ technicians = [T1, T2, T3] } = {}) {
  await pool.query(`TRUNCATE ${[...TABLES, 'service_type'].join(', ')}`);
  await pool.query(
    `INSERT INTO garage_config (time_zone, operating_days, opening_time, closing_time,
       horizon_days, deposit_percent, self_cancel_minutes, max_active_bookings,
       max_checkout_holds, no_show_grace_minutes)
     VALUES ('Europe/London', 'MON-FRI', '09:00', '17:00', 60, 10, 120, 2, 1, 30)`,
  );
  await pool.query('INSERT INTO bay (bay_number) VALUES (1), (2), (3)');
  await pool.query(
    `INSERT INTO app_user (id, email, role, status) VALUES ($1, 't94-admin@test.invalid', 'GARAGE_ADMIN', 'ACTIVE')`,
    [ADMIN],
  );
  for (const [i, id] of technicians.entries()) {
    await pool.query(
      `INSERT INTO app_user (id, email, role, status) VALUES ($1, $2, 'TECHNICIAN', 'ACTIVE')`,
      [id, `t94-tech-${i}@test.invalid`],
    );
    await pool.query(`INSERT INTO staff_profile (user_id, full_name) VALUES ($1, $2)`, [
      id,
      `T94 Tech ${i}`,
    ]);
  }
  for (const [i, id] of [C1, C2].entries()) {
    await pool.query(
      `INSERT INTO app_user (id, email, role, status, email_verified_at)
       VALUES ($1, $2, 'CUSTOMER', 'ACTIVE', now())`,
      [id, `t94-customer-${i}@test.invalid`],
    );
    await pool.query(
      `INSERT INTO vehicle (id, owner_id, registration_number, make, model, manufacture_year, fuel_type)
       VALUES ($1, $2, $3, 'Ford', 'Focus', 2020, 'PETROL')`,
      [carOf(id), id, `T94C${i}`],
    );
  }
  await pool.query(
    `INSERT INTO service_type (id, name, duration_minutes, price_pence, is_active)
     VALUES ($1, 'Full service', 60, 6000, true)`,
    [SERVICE],
  );
}

/** The first weekday after today, and yesterday, by the database clock in London. */
async function days() {
  const { rows } = await pool.query(
    `SELECT to_char(d, 'YYYY-MM-DD') AS day
     FROM generate_series((now() AT TIME ZONE 'Europe/London')::date + 1,
                          (now() AT TIME ZONE 'Europe/London')::date + 7, interval '1 day') AS d
     WHERE EXTRACT(ISODOW FROM d) <= 5 ORDER BY d LIMIT 1`,
  );
  const past = await pool.query(
    `SELECT to_char((now() AT TIME ZONE 'Europe/London')::date - 1, 'YYYY-MM-DD') AS day`,
  );
  return { day: rows[0].day, yesterday: past.rows[0].day };
}

/** The instant of `time` London on `day`, as an ISO 8601 string with an offset. */
async function at(day, time) {
  const { rows } = await pool.query(
    `SELECT ($1::date + $2::time) AT TIME ZONE 'Europe/London' AS t`,
    [day, time],
  );
  return rows[0].t.toISOString();
}

/** A booking for C1's car: CONFIRMED by default, or a live hold with `hold: true`. */
async function book({ day, time, minutes = 60, bay, technician, status = 'CONFIRMED', hold }) {
  const pending = hold === true;
  const { rows } = await pool.query(
    `INSERT INTO booking (customer_id, vehicle_id, created_by, service_type_id,
       service_name_snapshot, duration_minutes_snapshot, price_pence_snapshot, deposit_pence,
       balance_pence, registration_snapshot, day, start_at, end_at, bay_number, technician_id,
       status, balance_status, expires_at)
     VALUES ($1, $2, $1, $3, 'Full service', $4, 6000, 600, 5400, 'T94C0', $5,
       ($5::date + $6::time) AT TIME ZONE 'Europe/London',
       ($5::date + $6::time) AT TIME ZONE 'Europe/London' + make_interval(mins => $4),
       $7, $8, $9, $10, CASE WHEN $11 THEN now() + interval '5 minutes' END)
     RETURNING id`,
    [
      C1,
      carOf(C1),
      SERVICE,
      minutes,
      day,
      time,
      bay,
      technician,
      pending ? 'PENDING_PAYMENT' : status,
      pending || status === 'PENDING_PAYMENT' ? 'AWAITING_DEPOSIT' : 'DEPOSIT_PAID',
      pending,
    ],
  );
  return rows[0].id;
}

/** Records T1 (or `technician`) as unavailable over [from, to) London on `day`, as T-44 would. */
async function unavailable(day, from, to, technician = T1) {
  const window = { startAt: await at(day, from), endAt: await at(day, to) };
  await pool.query(
    `INSERT INTO technician_unavailability (technician_id, start_at, end_at, category, created_by)
     VALUES ($1, $2, $3, 'LEAVE', $4)`,
    [technician, window.startAt, window.endAt, T2],
  );
  return window;
}

async function row(id) {
  const { rows } = await pool.query(
    'SELECT status, technician_id, bay_number, start_at FROM booking WHERE id = $1',
    [id],
  );
  return rows[0];
}

async function auditsFor(id) {
  const { rows } = await pool.query(
    `SELECT action, from_state, to_state, reason, actor_user_id, details
     FROM audit_event WHERE entity_id = $1 ORDER BY occurred_at`,
    [id],
  );
  return rows;
}

describe('T-94 / US-BK-11 AC2, BR-33: each booking is moved or flagged', () => {
  beforeEach(() => garage());

  test('US-BK-11 AC2, BR-33: a booking in the window moves to a free technician, same bay and time', async () => {
    const { day } = await days();
    const id = await book({ day, time: '10:00', bay: 2, technician: T1 });
    const before = await row(id);
    const window = await unavailable(day, '09:00', '12:00');

    const result = await flagForReassignment(T1, window, GARAGE_ADMIN, { random: () => 0 });

    const after = await row(id);
    assert.equal(after.status, 'CONFIRMED');
    assert.equal(after.technician_id, T2, 'tie between T2 and T3 on 0 minutes, random 0 → T2');
    assert.equal(after.bay_number, 2, 'BR-33: the bay stays');
    assert.deepEqual(after.start_at, before.start_at, 'BR-33: the time stays');
    assert.deepEqual(
      result.map((r) => [r.id, r.status, r.technicianId, r.bayNumber]),
      [[id, 'CONFIRMED', T2, 2]],
    );
    assert.deepEqual(await auditsFor(id), [
      {
        action: 'BOOKING_TECHNICIAN_MOVED',
        from_state: 'CONFIRMED',
        to_state: 'CONFIRMED',
        reason: 'TECHNICIAN_UNAVAILABLE',
        actor_user_id: ADMIN,
        details: { technicianId: { from: T1, to: T2 } },
      },
    ]);
  });

  test('US-BK-11 AC2, TR-04: with nobody free, the booking is flagged REASSIGNMENT_REQUIRED', async () => {
    await garage({ technicians: [T1, T2] });
    const { day } = await days();
    const id = await book({ day, time: '10:00', bay: 1, technician: T1 });
    await book({ day, time: '10:30', minutes: 60, bay: 2, technician: T2 }); // T2 busy 10:30–11:30
    const window = await unavailable(day, '09:00', '12:00');

    const [result] = await flagForReassignment(T1, window, GARAGE_ADMIN);

    assert.equal(result.status, 'REASSIGNMENT_REQUIRED');
    assert.equal(
      (await row(id)).technician_id,
      T1,
      'the technician stays until the admin resolves it',
    );
    const [event] = await auditsFor(id);
    assert.equal(event.action, 'BOOKING_FLAGGED');
    assert.equal(event.to_state, 'REASSIGNMENT_REQUIRED');
  });

  test('BR-11, D-01: the replacement is the free technician with fewer booked minutes that day', async () => {
    const { day } = await days();
    const id = await book({ day, time: '10:00', bay: 1, technician: T1 });
    await book({ day, time: '13:00', minutes: 120, bay: 2, technician: T2 });
    await book({ day, time: '13:00', bay: 3, technician: T3 });
    const window = await unavailable(day, '09:00', '12:00');

    await flagForReassignment(T1, window, GARAGE_ADMIN, { random: () => assert.fail('no tie') });
    assert.equal((await row(id)).technician_id, T3);
  });

  test("BR-11 (EC-33): an open hold counts towards the replacement's workload", async () => {
    const { day } = await days();
    const id = await book({ day, time: '10:00', bay: 1, technician: T1 });
    await book({ day, time: '14:00', bay: 2, technician: T2, hold: true }); // T2: 60 minutes held
    const window = await unavailable(day, '09:00', '12:00');

    await flagForReassignment(T1, window, GARAGE_ADMIN, { random: () => assert.fail('no tie') });
    assert.equal((await row(id)).technician_id, T3);
  });

  test('BR-06: a technician busy then, with a booking or a hold, or unavailable, is not chosen', async () => {
    const { day } = await days();
    const id = await book({ day, time: '10:00', bay: 1, technician: T1 });
    await book({ day, time: '10:00', bay: 2, technician: T2, hold: true });
    await unavailable(day, '09:30', '10:30', T3);
    const window = await unavailable(day, '09:00', '12:00');

    const [result] = await flagForReassignment(T1, window, GARAGE_ADMIN);
    assert.deepEqual([result.id, result.status], [id, 'REASSIGNMENT_REQUIRED']);
  });
});

describe('T-94 / BR-32, BR-34: which bookings are affected', () => {
  beforeEach(() => garage());

  test('BR-32: holds, other states, bookings outside the window and other technicians are untouched', async () => {
    const { day } = await days();
    const hold = await book({ day, time: '09:00', bay: 1, technician: T1, hold: true });
    const flagged = await book({
      day,
      time: '10:00',
      bay: 1,
      technician: T1,
      status: 'REASSIGNMENT_REQUIRED',
    });
    const later = await book({ day, time: '15:00', bay: 1, technician: T1 });
    const theirs = await book({ day, time: '11:00', bay: 2, technician: T2 });
    const window = await unavailable(day, '09:00', '12:00');

    assert.deepEqual(await flagForReassignment(T1, window, GARAGE_ADMIN), []);
    for (const [id, status, technician] of [
      [hold, 'PENDING_PAYMENT', T1],
      [flagged, 'REASSIGNMENT_REQUIRED', T1],
      [later, 'CONFIRMED', T1],
      [theirs, 'CONFIRMED', T2],
    ]) {
      const r = await row(id);
      assert.deepEqual([r.status, r.technician_id], [status, technician]);
    }
    const { rows } = await pool.query('SELECT count(*)::int AS n FROM audit_event');
    assert.equal(rows[0].n, 0);
  });

  test('BR-32: a booking that only partly overlaps the window is affected', async () => {
    const { day } = await days();
    const id = await book({ day, time: '11:30', bay: 1, technician: T1 }); // 11:30–12:30
    const window = await unavailable(day, '09:00', '12:00');
    const [result] = await flagForReassignment(T1, window, GARAGE_ADMIN, { random: () => 0 });
    assert.equal(result.id, id);
  });

  test('US-BK-18, BR-34: with no window, every future booking is handled; finished ones are not', async () => {
    const { day, yesterday } = await days();
    const past = await book({ day: yesterday, time: '10:00', bay: 1, technician: T1 });
    const first = await book({ day, time: '10:00', bay: 1, technician: T1 });
    const second = await book({ day, time: '14:00', bay: 1, technician: T1 });
    await book({ day, time: '14:00', bay: 2, technician: T2 });
    await book({ day, time: '14:00', bay: 3, technician: T3 }); // nobody free at 14:00
    await pool.query(`UPDATE app_user SET status = 'DISABLED' WHERE id = $1`, [T1]); // as T-51 does

    const result = await flagForReassignment(T1, undefined, TECH_ADMIN, { random: () => 0 });

    assert.deepEqual(
      result.map((r) => [r.id, r.status]),
      [
        [first, 'CONFIRMED'],
        [second, 'REASSIGNMENT_REQUIRED'],
      ],
      'soonest first: the 10:00 booking moved, the 14:00 one flagged',
    );
    assert.equal((await row(past)).technician_id, T1, 'a finished booking is left alone');
    assert.equal((await auditsFor(first))[0].reason, 'TECHNICIAN_DISABLED');
  });

  test('the public bookings.flagForReassignment runs the real function', async () => {
    const { day } = await days();
    const id = await book({ day, time: '10:00', bay: 1, technician: T1 });
    const window = await unavailable(day, '09:00', '12:00');
    const [result] = await bookings.flagForReassignment(T1, window, GARAGE_ADMIN);
    assert.equal(result.id, id);
    assert.notEqual((await row(id)).technician_id, T1);
  });
});

describe('T-94: who may call it, and how', () => {
  beforeEach(() => garage());

  test('US-BK-11 [Sec]: only a garage admin may pass a window; only a tech admin may omit it', async () => {
    const { day } = await days();
    const window = { startAt: await at(day, '09:00'), endAt: await at(day, '12:00') };
    const technician = { id: T2, role: 'TECHNICIAN' };
    const customer = { id: C1, role: 'CUSTOMER' };
    for (const actor of [TECH_ADMIN, technician, customer, undefined]) {
      await assert.rejects(flagForReassignment(T1, window, actor), ForbiddenError);
    }
    for (const actor of [GARAGE_ADMIN, technician, customer]) {
      await assert.rejects(flagForReassignment(T1, undefined, actor), ForbiddenError);
    }
  });

  test('BR-32: a window must be two instants with offsets, start before end', async () => {
    const { day } = await days();
    const start = await at(day, '09:00');
    const end = await at(day, '12:00');
    for (const window of [
      { startAt: end, endAt: start },
      { startAt: start, endAt: start },
      { startAt: '2099-01-05T09:00:00', endAt: end }, // no offset
      { startAt: 'soon', endAt: end },
      null,
    ]) {
      await assert.rejects(flagForReassignment(T1, window, GARAGE_ADMIN), ValidationError);
    }
  });

  test('a malformed technician ID, or a call inside a transaction, is refused', async () => {
    const { day } = await days();
    const window = { startAt: await at(day, '09:00'), endAt: await at(day, '12:00') };
    await assert.rejects(flagForReassignment('not-a-uuid', window, GARAGE_ADMIN), TypeError);
    await assert.rejects(
      withTransaction(() => flagForReassignment(T1, window, GARAGE_ADMIN)),
      /owns its transactions/,
    );
  });
});

describe('T-94 / BR-12: a move and a new checkout at the same moment', () => {
  test('BR-12: the move and a checkout never both take the last free technician', async () => {
    // Checkout does more work before its transaction than the move does, so the move
    // starts a little later each round (0 to 11 ms) until their reads overlap.
    const later = (ms, run) => new Promise((resolve) => setTimeout(resolve, ms)).then(run);
    for (let round = 0; round < 24; round += 1) {
      await garage({ technicians: [T1, T2] });
      const { day } = await days();
      const id = await book({ day, time: '10:00', bay: 1, technician: T1 });
      const window = await unavailable(day, '09:00', '12:00');

      // T2 is the only technician who could take either: the moved booking or C2's hold.
      const [moved, held] = await Promise.allSettled([
        later(round % 12, () => flagForReassignment(T1, window, GARAGE_ADMIN)),
        startCheckout(
          { id: C2, role: 'CUSTOMER' },
          { vehicleId: carOf(C2), serviceId: SERVICE, day, time: '10:00' },
        ),
      ]);
      assert.equal(moved.status, 'fulfilled', String(moved.reason));

      const { rows } = await pool.query(
        `SELECT count(*)::int AS n FROM booking
         WHERE technician_id = $1 AND status IN ('CONFIRMED', 'REASSIGNMENT_REQUIRED', 'PENDING_PAYMENT')`,
        [T2],
      );
      assert.equal(rows[0].n, 1, `round ${round}: T2 has exactly one booking at 10:00`);
      const booking = await row(id);
      if (held.status === 'fulfilled') {
        assert.equal(
          booking.status,
          'REASSIGNMENT_REQUIRED',
          `round ${round}: hold first, so flagged`,
        );
      } else {
        assert.ok(held.reason instanceof SlotTakenError, String(held.reason));
        assert.equal(
          booking.technician_id,
          T2,
          `round ${round}: move first, so the slot was taken`,
        );
      }
    }
  });
});
