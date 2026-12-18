// T-25, US-BK-01: getAvailability end to end against the garage_test database.
// The window starts tomorrow (CFG-07), so the fixtures are built around it. Each
// test runs in a transaction that is always rolled back; inside it every other bay
// and technician is switched off, so leftover data cannot change the answer.
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { after, before, describe, test } from 'node:test';

import { NotFoundError } from '../../../shared/errors.js';
import { closePool, pool, withTransaction } from '../../../shared/db.js';
import { getAvailability } from '../service.js';

const BAY = 22301;
const LONDON = 'Europe/London';

before(async () => {
  const { rows } = await pool.query('SELECT current_database() AS name');
  assert.equal(rows[0].name, 'garage_test', 'Booking tests require the garage_test database');
});

after(() => closePool());

async function createFixture(db, { operatingDays = 'MON-SUN' } = {}) {
  // One garage, open 09:00–12:00, so a 60-minute service has three start times.
  await db.query(
    `INSERT INTO garage_config (id, time_zone, operating_days, opening_time, closing_time,
       horizon_days, deposit_percent, self_cancel_minutes, max_active_bookings,
       max_checkout_holds, no_show_grace_minutes)
     VALUES (1, $1, $2, '09:00', '12:00', 60, 10, 120, 2, 1, 30)
     ON CONFLICT (id) DO UPDATE SET time_zone = $1, operating_days = $2,
       opening_time = '09:00', closing_time = '12:00', horizon_days = 60`,
    [LONDON, operatingDays],
  );

  // Only this test's bay and technician count.
  await db.query('UPDATE bay SET is_active = false');
  await db.query(
    `INSERT INTO bay (bay_number, is_active) VALUES ($1, true)
     ON CONFLICT (bay_number) DO UPDATE SET is_active = true`,
    [BAY],
  );
  await db.query(`UPDATE app_user SET status = 'DISABLED' WHERE role = 'TECHNICIAN'`);
  await db.query('UPDATE calendar_day SET is_closed = false');

  const customerId = randomUUID();
  const technicianId = randomUUID();
  const serviceId = randomUUID();
  const vehicleId = randomUUID();
  await db.query(
    `INSERT INTO app_user (id, email, role)
     VALUES ($1::uuid, $1::text || '@test.invalid', 'CUSTOMER'),
            ($2::uuid, $2::text || '@test.invalid', 'TECHNICIAN')`,
    [customerId, technicianId],
  );
  await db.query(
    `INSERT INTO customer_profile (user_id, full_name, phone_number)
     VALUES ($1, 'T25 Customer', '+447700900000')`,
    [customerId],
  );
  await db.query(`INSERT INTO staff_profile (user_id, full_name) VALUES ($1, 'T25 Tech')`, [
    technicianId,
  ]);
  await db.query(
    `INSERT INTO service_type (id, name, duration_minutes, price_pence)
     VALUES ($1::uuid, 'T25-' || $1::text, 60, 6000)`,
    [serviceId],
  );
  await db.query(
    `INSERT INTO vehicle (id, owner_id, registration_number, make, model, manufacture_year, fuel_type)
     VALUES ($1, $2, 'T25AAA', 'Ford', 'Focus', 2020, 'PETROL')`,
    [vehicleId, customerId],
  );

  const { rows } = await db.query(
    `SELECT to_char((now() AT TIME ZONE $1)::date + 1, 'YYYY-MM-DD') AS tomorrow`,
    [LONDON],
  );
  const tomorrow = rows[0].tomorrow;

  /** The exact instant of `time` on `day` in London. */
  const instant = async (day, time) =>
    (await db.query(`SELECT ($1::date + $2::time) AT TIME ZONE $3 AS t`, [day, time, LONDON]))
      .rows[0].t;

  /** A 60-minute booking tomorrow at `time`. hold: 'live' or 'lapsed' for checkout holds. */
  async function book(time, { status = 'CONFIRMED', hold = null } = {}) {
    await db.query('INSERT INTO calendar_day (day) VALUES ($1) ON CONFLICT DO NOTHING', [tomorrow]);
    await db.query(
      `INSERT INTO booking (
         customer_id, vehicle_id, created_by, service_type_id, service_name_snapshot,
         duration_minutes_snapshot, price_pence_snapshot, deposit_pence, balance_pence,
         registration_snapshot, day, start_at, end_at, bay_number, technician_id, status,
         balance_status, expires_at)
       VALUES ($1, $2, $1, $3, 'T25 Service', 60, 6000, 600, 5400, 'T25AAA', $4,
         $5::timestamptz, $5::timestamptz + interval '60 minutes', $6, $7, $8,
         CASE WHEN $8 = 'PENDING_PAYMENT' THEN 'AWAITING_DEPOSIT' ELSE 'DEPOSIT_PAID' END,
         CASE $9::text WHEN 'live' THEN now() + interval '1 minute'
                       WHEN 'lapsed' THEN now() - interval '1 minute' END)`,
      [
        customerId,
        vehicleId,
        serviceId,
        tomorrow,
        await instant(tomorrow, time),
        BAY,
        technicianId,
        status,
        hold,
      ],
    );
  }

  async function away(fromTime, toTime) {
    await db.query(
      `INSERT INTO technician_unavailability (technician_id, start_at, end_at, category, created_by)
       VALUES ($1, $2, $3, 'LEAVE', $1)`,
      [technicianId, await instant(tomorrow, fromTime), await instant(tomorrow, toTime)],
    );
  }

  async function close(day) {
    await db.query(
      `INSERT INTO calendar_day (day, is_closed, closure_reason) VALUES ($1, true, 'Test closure')
       ON CONFLICT (day) DO UPDATE SET is_closed = true, closure_reason = 'Test closure'`,
      [day],
    );
  }

  return { serviceId, technicianId, tomorrow, book, away, close };
}

async function withRolledBackFixture(options, run) {
  const rollback = new Error('Roll back the test fixture');
  try {
    await withTransaction(async (db) => {
      await run(db, await createFixture(db, options));
      throw rollback;
    });
  } catch (error) {
    if (error !== rollback) throw error;
  }
}

const timesOn = (result, day) => result.days.find((d) => d.day === day)?.times;

describe('T-25 / US-BK-01: getAvailability', () => {
  test('CFG-07: the window is tomorrow to today + 60, every open day listed', () =>
    withRolledBackFixture({}, async (db, { serviceId, tomorrow }) => {
      const result = await getAvailability(serviceId, { db });
      assert.equal(result.fromDay, tomorrow);
      assert.equal(result.days.length, 60);
      assert.equal(result.days[0].day, tomorrow);
      assert.equal(result.days.at(-1).day, result.toDay);
      assert.deepEqual(timesOn(result, tomorrow), ['09:00', '10:00', '11:00']);
    }));

  test('BR-04: a confirmed booking or a live hold takes the slot; a lapsed hold does not', () =>
    withRolledBackFixture({}, async (db, { serviceId, tomorrow, book }) => {
      await book('09:00');
      await book('10:00', { status: 'PENDING_PAYMENT', hold: 'live' });
      await book('11:00', { status: 'PENDING_PAYMENT', hold: 'lapsed' });
      const result = await getAvailability(serviceId, { db });
      assert.deepEqual(timesOn(result, tomorrow), ['11:00']);
    }));

  test('BR-04: cancelled and completed bookings free the slot', () =>
    withRolledBackFixture({}, async (db, { serviceId, tomorrow, book }) => {
      await book('09:00', { status: 'CUSTOMER_CANCELLED' });
      await book('10:00', { status: 'COMPLETED' });
      const result = await getAvailability(serviceId, { db });
      assert.deepEqual(timesOn(result, tomorrow), ['09:00', '10:00', '11:00']);
    }));

  test('BR-06: the only technician on leave removes those slots', () =>
    withRolledBackFixture({}, async (db, { serviceId, tomorrow, away }) => {
      await away('09:00', '10:30');
      const result = await getAvailability(serviceId, { db });
      assert.deepEqual(timesOn(result, tomorrow), ['11:00']);
    }));

  test('a fully booked day stays listed with no times (W-12 greys it out)', () =>
    withRolledBackFixture({}, async (db, { serviceId, tomorrow, book }) => {
      for (const time of ['09:00', '10:00', '11:00']) await book(time);
      const result = await getAvailability(serviceId, { db });
      assert.deepEqual(timesOn(result, tomorrow), []);
    }));

  test('BR-01, CFG-03: a closed day is not listed', () =>
    withRolledBackFixture({}, async (db, { serviceId, tomorrow, close }) => {
      await close(tomorrow);
      const result = await getAvailability(serviceId, { db });
      assert.equal(timesOn(result, tomorrow), undefined);
      assert.equal(result.days.length, 59);
    }));

  test('BR-01, CFG-02: non-operating weekdays are not listed', () =>
    withRolledBackFixture({ operatingDays: 'MON-FRI' }, async (db, { serviceId }) => {
      const result = await getAvailability(serviceId, { db });
      for (const { day } of result.days) {
        const weekday = new Date(`${day}T12:00:00Z`).getUTCDay(); // 0 Sunday, 6 Saturday
        assert.ok(weekday >= 1 && weekday <= 5, `${day} is a weekend`);
      }
    }));

  test('no active technicians or bays means no times at all', () =>
    withRolledBackFixture({}, async (db, { serviceId, technicianId }) => {
      await db.query(`UPDATE app_user SET status = 'DISABLED' WHERE id = $1`, [technicianId]);
      const result = await getAvailability(serviceId, { db });
      assert.ok(result.days.every((d) => d.times.length === 0));
    }));

  test('an unknown or switched-off service is a NotFoundError', () =>
    withRolledBackFixture({}, async (db, { serviceId }) => {
      await assert.rejects(getAvailability(randomUUID(), { db }), NotFoundError);
      await db.query('UPDATE service_type SET is_active = false WHERE id = $1', [serviceId]);
      await assert.rejects(getAvailability(serviceId, { db }), NotFoundError);
    }));

  test('US-BK-01 AC3 [Sec] / BR-09: only dates and start times are returned', () =>
    withRolledBackFixture({}, async (db, { serviceId, technicianId, book }) => {
      await book('09:00');
      const result = await getAvailability(serviceId, { db });
      assert.deepEqual(Object.keys(result).sort(), ['days', 'fromDay', 'toDay']);
      const text = JSON.stringify(result);
      assert.equal(text.includes(technicianId), false);
      assert.equal(text.includes(String(BAY)), false);
      assert.doesNotMatch(text, /bay|technician|startAt|endAt/i);
    }));
});
