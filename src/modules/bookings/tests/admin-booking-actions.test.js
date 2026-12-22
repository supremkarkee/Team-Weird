// T-94 part 2: the garage admin's booking actions (markNoShow, cancelAsAdmin, reassign,
// reschedule) through the public bookings interface, against real PostgreSQL in a
// schema of this file's own (helpers/own-schema.js), so the race tests can use several
// connections.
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
  'payment_transaction',
  'invoice',
  'audit_event',
];
const own = await createOwnSchema('t94_admin', TABLES, {
  sequences: ['invoice_number_seq', 'credit_note_number_seq'],
});

const { pool } = await import('../../../shared/db.js');
const bookings = await import('../index.js');
const { ConflictError, ForbiddenError, NotFoundError } = await import('../../../shared/errors.js');

const T1 = '00000000-0000-4000-8000-0000000094e1';
const T2 = '00000000-0000-4000-8000-0000000094e2';
const C1 = '00000000-0000-4000-8000-0000000094d1';
const ADMIN = '00000000-0000-4000-8000-0000000094b1';
const SERVICE = '11111111-1111-4111-8111-1111111194b1';
const CAR = '33333333-3333-4333-8333-3333333394d1';
const GARAGE_ADMIN = Object.freeze({ id: ADMIN, role: 'GARAGE_ADMIN' });
const NOT_ADMINS = [
  { id: C1, role: 'CUSTOMER' },
  { id: T1, role: 'TECHNICIAN' },
  { id: ADMIN, role: 'TECH_ADMIN' },
  { id: ADMIN, role: 'SUPER_ADMIN' },
  undefined,
];

before(async () => {
  const { rows } = await pool.query(`SELECT current_setting('search_path') AS path`);
  assert.equal(rows[0].path, own.schema);
});

after(async () => {
  await pool.end();
  await own.drop();
});

/** 09:00–17:00 weekdays, three bays, technicians T1 and T2, customer C1 with one car. */
beforeEach(async () => {
  await pool.query(`TRUNCATE ${[...TABLES, 'service_type'].join(', ')}`);
  await pool.query(
    `INSERT INTO garage_config (time_zone, operating_days, opening_time, closing_time,
       horizon_days, deposit_percent, self_cancel_minutes, max_active_bookings,
       max_checkout_holds, no_show_grace_minutes)
     VALUES ('Europe/London', 'MON-FRI', '09:00', '17:00', 60, 10, 120, 2, 1, 30)`,
  );
  await pool.query('INSERT INTO bay (bay_number) VALUES (1), (2), (3)');
  await pool.query(
    `INSERT INTO app_user (id, email, role, status) VALUES
       ($1, 't94b-admin@test.invalid', 'GARAGE_ADMIN', 'ACTIVE'),
       ($2, 't94b-tech1@test.invalid', 'TECHNICIAN', 'ACTIVE'),
       ($3, 't94b-tech2@test.invalid', 'TECHNICIAN', 'ACTIVE')`,
    [ADMIN, T1, T2],
  );
  await pool.query(
    `INSERT INTO staff_profile (user_id, full_name) VALUES ($1, 'Tech One'), ($2, 'Tech Two')`,
    [T1, T2],
  );
  await pool.query(
    `INSERT INTO app_user (id, email, role, status, email_verified_at)
     VALUES ($1, 't94b-customer@test.invalid', 'CUSTOMER', 'ACTIVE', now())`,
    [C1],
  );
  await pool.query(
    `INSERT INTO customer_profile (user_id, full_name, phone_number)
     VALUES ($1, 'Cara Customer', '+447700900094')`,
    [C1],
  );
  await pool.query(
    `INSERT INTO vehicle (id, owner_id, registration_number, make, model, manufacture_year, fuel_type)
     VALUES ($1, $2, 'T94 ADM', 'Ford', 'Focus', 2020, 'PETROL')`,
    [CAR, C1],
  );
  await pool.query(
    `INSERT INTO service_type (id, name, duration_minutes, price_pence, is_active)
     VALUES ($1, 'Full service', 60, 6000, true)`,
    [SERVICE],
  );
});

/**
 * A booking for C1's car. Give `day` and `time` (London), or `minutesFromNow` for one
 * whose start is that far from the database clock (negative = already started).
 */
async function book({ day, time, minutesFromNow, bay = 1, technician = T1, status = 'CONFIRMED' }) {
  const start =
    minutesFromNow === undefined
      ? (
          await pool.query(`SELECT ($1::date + $2::time) AT TIME ZONE 'Europe/London' AS t`, [
            day,
            time,
          ])
        ).rows[0].t
      : (
          await pool.query(
            `SELECT date_trunc('minute', now()) + make_interval(mins => $1::int) AS t`,
            [minutesFromNow],
          )
        ).rows[0].t;
  const { rows } = await pool.query(
    `INSERT INTO booking (customer_id, vehicle_id, created_by, service_type_id,
       service_name_snapshot, duration_minutes_snapshot, price_pence_snapshot, deposit_pence,
       balance_pence, registration_snapshot, day, start_at, end_at, bay_number, technician_id,
       status, balance_status, confirmed_at)
     VALUES ($1, $2, $1, $3, 'Full service', 60, 6000, 600, 5400, 'T94 ADM',
       ($4::timestamptz AT TIME ZONE 'Europe/London')::date, $4, $4 + interval '60 minutes',
       $5, $6, $7, 'DEPOSIT_PAID', now())
     RETURNING id`,
    [C1, CAR, SERVICE, start, bay, technician, status],
  );
  return rows[0].id;
}

async function row(id) {
  const { rows } = await pool.query(
    `SELECT status, balance_status, technician_id, bay_number, to_char(day, 'YYYY-MM-DD') AS day,
            start_at, end_at, no_show_marked_at, cancelled_at, cancelled_by,
            cancellation_reason, cancellation_refund_percent
     FROM booking WHERE id = $1`,
    [id],
  );
  return rows[0];
}

async function auditsFor(id) {
  const { rows } = await pool.query(
    `SELECT action, from_state, to_state, reason, actor_user_id, actor_role_snapshot
     FROM audit_event WHERE entity_id = $1 ORDER BY occurred_at`,
    [id],
  );
  return rows;
}

describe('T-94 / US-BK-16: markNoShow', () => {
  test('US-BK-16 AC1, TR-07, BR-40: past start + grace, it becomes NO_SHOW; the deposit is kept', async () => {
    const id = await book({ minutesFromNow: -31 });
    await bookings.markNoShow(id, GARAGE_ADMIN);
    const b = await row(id);
    assert.equal(b.status, 'NO_SHOW');
    assert.equal(b.balance_status, 'DEPOSIT_PAID', 'no balance is due or charged');
    assert.ok(b.no_show_marked_at);
    assert.deepEqual(await auditsFor(id), [
      {
        action: 'BOOKING_NO_SHOW',
        from_state: 'CONFIRMED',
        to_state: 'NO_SHOW',
        reason: null,
        actor_user_id: ADMIN,
        actor_role_snapshot: 'GARAGE_ADMIN',
      },
    ]);
  });

  test('BR-40, CFG-15: within the grace period it is too early (409)', async () => {
    const id = await book({ minutesFromNow: -29 });
    await assert.rejects(bookings.markNoShow(id, GARAGE_ADMIN), (e) => {
      assert.ok(e instanceof ConflictError);
      assert.equal(e.message, 'too_early');
      return true;
    });
    assert.equal((await row(id)).status, 'CONFIRMED');
    assert.deepEqual(await auditsFor(id), []);
  });

  test('BR-40: the grace comes from the garage settings', async () => {
    await pool.query('UPDATE garage_config SET no_show_grace_minutes = 0');
    const id = await book({ minutesFromNow: -1 });
    await bookings.markNoShow(id, GARAGE_ADMIN);
    assert.equal((await row(id)).status, 'NO_SHOW');
  });

  test('BR-40: only a CONFIRMED booking (409 otherwise, unchanged)', async () => {
    for (const status of ['REASSIGNMENT_REQUIRED', 'COMPLETED', 'NO_SHOW', 'CANCELLED_ADMIN']) {
      const id = await book({ minutesFromNow: -120, status, bay: 2 });
      await assert.rejects(bookings.markNoShow(id, GARAGE_ADMIN), {
        name: 'ConflictError',
        message: 'not_confirmed',
      });
      assert.equal((await row(id)).status, status);
      await pool.query('DELETE FROM booking WHERE id = $1', [id]);
    }
  });

  test('MS-BK-09 [Sec]: only a garage admin may mark a no-show (403, unchanged)', async () => {
    const id = await book({ minutesFromNow: -60 });
    for (const actor of NOT_ADMINS) {
      await assert.rejects(bookings.markNoShow(id, actor), ForbiddenError);
    }
    assert.equal((await row(id)).status, 'CONFIRMED');
  });

  test('an unknown or malformed booking ID is not found (404)', async () => {
    await assert.rejects(
      bookings.markNoShow('00000000-0000-4000-8000-00000000dead', GARAGE_ADMIN),
      NotFoundError,
    );
    await assert.rejects(bookings.markNoShow("1' OR '1'='1", GARAGE_ADMIN), NotFoundError);
  });

  test('BR-44: marking twice refuses the second time and audits once', async () => {
    const id = await book({ minutesFromNow: -45 });
    await bookings.markNoShow(id, GARAGE_ADMIN);
    await assert.rejects(bookings.markNoShow(id, GARAGE_ADMIN), ConflictError);
    assert.equal((await auditsFor(id)).length, 1);
  });
});
