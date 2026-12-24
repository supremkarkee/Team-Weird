// T-58.3, US-BK-12, BR-01, BR-02, BR-03, BR-35,
// BR-45, BR-47, W-32, #96
// Integration tests for alternative appointment availability.

import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { after, before, beforeEach, describe, test } from 'node:test';

import { pool } from '../../../shared/db.js';

import {
  ConflictError,
  ForbiddenError,
  NotFoundError,
  ValidationError,
} from '../../../shared/errors.js';

import { getReschedulingOptions } from '../rescheduling-options.js';

const administrator = {
  id: randomUUID(),
  role: 'GARAGE_ADMIN',
};

const technicianA = randomUUID();
const technicianB = randomUUID();
const technicianC = randomUUID();
const bookingId = randomUUID();

let db;
let today;
let originalDay;
let alternativeDay;
let weekend;
let beyondHorizon;

before(async () => {
  db = await pool.connect();

  const { rows } = await db.query('SELECT current_database() AS database_name');

  assert.equal(rows[0].database_name, 'garage_test', 'Availability tests must use garage_test.');

  await db.query('BEGIN');

  await db.query(`
    CREATE TEMP TABLE garage_config ON COMMIT DROP
    AS SELECT * FROM public.garage_config WITH NO DATA;

    CREATE TEMP TABLE calendar_day ON COMMIT DROP
    AS SELECT * FROM public.calendar_day WITH NO DATA;

    CREATE TEMP TABLE app_user ON COMMIT DROP
    AS SELECT * FROM public.app_user WITH NO DATA;

    CREATE TEMP TABLE staff_profile ON COMMIT DROP
    AS SELECT * FROM public.staff_profile WITH NO DATA;

    CREATE TEMP TABLE technician_unavailability ON COMMIT DROP
    AS SELECT * FROM public.technician_unavailability WITH NO DATA;

    CREATE TEMP TABLE booking ON COMMIT DROP
    AS SELECT * FROM public.booking WITH NO DATA;
  `);

  const dates = await db.query(`
    WITH garage_clock AS (
      SELECT (now() AT TIME ZONE 'Europe/London')::date AS today
    )
    SELECT
      to_char(today, 'YYYY-MM-DD') AS today,
      to_char(
        date_trunc('week', today)::date + 7,
        'YYYY-MM-DD'
      ) AS original_day,
      to_char(
        date_trunc('week', today)::date + 8,
        'YYYY-MM-DD'
      ) AS alternative_day,
      to_char(
        date_trunc('week', today)::date + 12,
        'YYYY-MM-DD'
      ) AS weekend,
      to_char(today + 61, 'YYYY-MM-DD') AS beyond_horizon
    FROM garage_clock
  `);

  today = dates.rows[0].today;
  originalDay = dates.rows[0].original_day;
  alternativeDay = dates.rows[0].alternative_day;
  weekend = dates.rows[0].weekend;
  beyondHorizon = dates.rows[0].beyond_horizon;
});

after(async () => {
  if (db) {
    try {
      await db.query('ROLLBACK');
    } finally {
      db.release();
    }
  }

  await pool.end();
});

async function insertTechnician(id, name) {
  await db.query(
    `INSERT INTO pg_temp.app_user (id, role, status)
     VALUES ($1, 'TECHNICIAN', 'ACTIVE')`,
    [id],
  );

  await db.query(
    `INSERT INTO pg_temp.staff_profile (user_id, full_name)
     VALUES ($1, $2)`,
    [id, name],
  );
}

async function insertBooking({
  id = randomUUID(),
  day = alternativeDay,
  start = '10:00',
  duration = 60,
  technicianId = technicianB,
  status = 'CONFIRMED',
  expirySeconds = null,
} = {}) {
  await db.query(
    `INSERT INTO pg_temp.booking (
       id, day, start_at, end_at,
       service_name_snapshot,
       duration_minutes_snapshot,
       technician_id, bay_number,
       status, balance_status,
       registration_snapshot,
       admin_note, expires_at
     )
     VALUES (
       $1,
       $2::date,
       ($2::date + $3::time) AT TIME ZONE 'Europe/London',
       (($2::date + $3::time) AT TIME ZONE 'Europe/London')
         + make_interval(mins => $4::integer),
       'Synthetic Service',
       $4,
       $5,
       1,
       $6,
       'DEPOSIT_PAID',
       'AB12CDE',
       'Synthetic confidential note',
       CASE
         WHEN $7::integer IS NULL THEN NULL
         ELSE now() + ($7::integer * interval '1 second')
       END
     )`,
    [id, day, start, duration, technicianId, status, expirySeconds],
  );

  return id;
}

async function insertAbsence(technicianId, start, end, deleted = false) {
  await db.query(
    `INSERT INTO pg_temp.technician_unavailability (
       technician_id, start_at, end_at, deleted_at
     )
     VALUES (
       $1,
       ($2::date + $3::time) AT TIME ZONE 'Europe/London',
       ($2::date + $4::time) AT TIME ZONE 'Europe/London',
       CASE WHEN $5::boolean THEN now() ELSE NULL END
     )`,
    [technicianId, alternativeDay, start, end, deleted],
  );
}

beforeEach(async () => {
  await db.query(`
    TRUNCATE
      pg_temp.garage_config,
      pg_temp.calendar_day,
      pg_temp.app_user,
      pg_temp.staff_profile,
      pg_temp.technician_unavailability,
      pg_temp.booking
  `);

  await db.query(`
    INSERT INTO pg_temp.garage_config (
      id, time_zone, operating_days,
      opening_time, closing_time,
      horizon_days, deposit_percent,
      self_cancel_minutes, max_active_bookings,
      max_checkout_holds, no_show_grace_minutes
    )
    VALUES (
      1, 'Europe/London', 'MON-FRI',
      '09:00', '17:00',
      60, 10, 120, 2, 1, 30
    )
  `);

  await insertTechnician(technicianA, 'Technician A');
  await insertTechnician(technicianB, 'Technician B');
  await insertTechnician(technicianC, 'Technician C');

  await insertBooking({
    id: bookingId,
    day: originalDay,
    technicianId: technicianA,
  });
});

function proposedAppointment(overrides = {}) {
  return {
    day: alternativeDay,
    time: '10:00',
    ...overrides,
  };
}

async function options(overrides = {}) {
  return getReschedulingOptions(bookingId, proposedAppointment(overrides), administrator, { db });
}

function availableIds(result) {
  return result.availableTechnicians.map((technician) => technician.id);
}

describe('T-58.3 alternative appointment availability', () => {
  test('returns all free active technicians', async () => {
    assert.deepEqual(availableIds(await options()), [technicianA, technicianB, technicianC]);
  });

  test('returns the original booking identifier', async () => {
    assert.equal((await options()).bookingId, bookingId);
  });

  test('returns the selected alternative appointment', async () => {
    const result = await options();

    assert.equal(result.appointment.day, alternativeDay);
    assert.equal(result.appointment.time, '10:00');
    assert.equal(result.appointment.durationMinutes, 60);
  });

  test('accepts a booking requiring reassignment', async () => {
    await db.query(
      `UPDATE pg_temp.booking
       SET status = 'REASSIGNMENT_REQUIRED'
       WHERE id = $1`,
      [bookingId],
    );

    assert.equal((await options()).availableTechnicians.length, 3);
  });

  test('excludes inactive technicians', async () => {
    await db.query(
      `UPDATE pg_temp.app_user
       SET status = 'DISABLED'
       WHERE id = $1`,
      [technicianB],
    );

    assert.deepEqual(availableIds(await options()), [technicianA, technicianC]);
  });

  test('returns no technicians when none are active', async () => {
    await db.query(`
      UPDATE pg_temp.app_user SET status = 'DISABLED'
    `);

    assert.deepEqual(availableIds(await options()), []);
  });
});

describe('T-58.3 booking horizon and garage calendar', () => {
  test('rejects the current garage date', async () => {
    await assert.rejects(options({ day: today }), ValidationError);
  });

  test('rejects a historical appointment date', async () => {
    await assert.rejects(options({ day: '2000-01-03' }), ValidationError);
  });

  test('rejects dates beyond the configured horizon', async () => {
    await assert.rejects(options({ day: beyondHorizon }), ValidationError);
  });

  test('rejects a non-operating weekday', async () => {
    await assert.rejects(options({ day: weekend }), ValidationError);
  });

  test('rejects an explicitly closed garage date', async () => {
    await db.query(
      `INSERT INTO pg_temp.calendar_day (
         day, is_closed, closure_reason
       )
       VALUES ($1, true, 'Scheduled maintenance')`,
      [alternativeDay],
    );

    await assert.rejects(options(), ValidationError);
  });

  test('allows a reopened garage date', async () => {
    await db.query(
      `INSERT INTO pg_temp.calendar_day (day, is_closed)
       VALUES ($1, false)`,
      [alternativeDay],
    );

    assert.equal((await options()).availableTechnicians.length, 3);
  });

  test('respects a reduced booking horizon', async () => {
    await db.query(`
      UPDATE pg_temp.garage_config SET horizon_days = 1
    `);

    await assert.rejects(options(), ValidationError);
  });
});

describe('T-58.3 operating hours and duration', () => {
  test('allows an appointment at opening time', async () => {
    const result = await options({ time: '09:00' });

    assert.equal(result.appointment.time, '09:00');
  });

  test('allows an appointment ending exactly at closing time', async () => {
    const result = await options({ time: '16:00' });

    assert.equal(result.appointment.durationMinutes, 60);
  });

  test('rejects appointments before opening', async () => {
    await assert.rejects(options({ time: '08:00' }), ValidationError);
  });

  test('rejects appointments starting at closing time', async () => {
    await assert.rejects(options({ time: '17:00' }), ValidationError);
  });

  test('rejects a non-hourly appointment', async () => {
    await assert.rejects(options({ time: '10:30' }), ValidationError);
  });

  test('preserves a two-hour booking duration', async () => {
    await db.query(
      `UPDATE pg_temp.booking
       SET end_at = start_at + interval '2 hours',
           duration_minutes_snapshot = 120
       WHERE id = $1`,
      [bookingId],
    );

    const result = await options();

    assert.equal(result.appointment.durationMinutes, 120);

    assert.equal(
      Date.parse(result.appointment.endAt) - Date.parse(result.appointment.startAt),
      120 * 60 * 1000,
    );
  });

  test('rejects a longer booking extending beyond closing', async () => {
    await db.query(
      `UPDATE pg_temp.booking
       SET end_at = start_at + interval '3 hours',
           duration_minutes_snapshot = 180
       WHERE id = $1`,
      [bookingId],
    );

    await assert.rejects(options({ time: '15:00' }), ValidationError);
  });

  test('ignores browser-supplied appointment duration', async () => {
    const result = await options({
      durationMinutes: 5,
    });

    assert.equal(result.appointment.durationMinutes, 60);
  });
});

describe('T-58.3 alternative appointment conflicts', () => {
  test('excludes an overlapping confirmed booking', async () => {
    await insertBooking();

    assert.deepEqual(availableIds(await options()), [technicianA, technicianC]);
  });

  test('excludes an overlapping flagged booking', async () => {
    await insertBooking({
      status: 'REASSIGNMENT_REQUIRED',
    });

    assert.deepEqual(availableIds(await options()), [technicianA, technicianC]);
  });

  test('detects a partial appointment overlap', async () => {
    await insertBooking({
      start: '09:30',
    });

    assert.deepEqual(availableIds(await options()), [technicianA, technicianC]);
  });

  test('allows a booking ending at the proposed start', async () => {
    await insertBooking({
      start: '09:00',
    });

    assert.equal((await options()).availableTechnicians.length, 3);
  });

  test('allows a booking starting at the proposed end', async () => {
    await insertBooking({
      start: '11:00',
    });

    assert.equal((await options()).availableTechnicians.length, 3);
  });

  test('excludes a technician with an active payment hold', async () => {
    await insertBooking({
      status: 'PENDING_PAYMENT',
      expirySeconds: 300,
    });

    assert.deepEqual(availableIds(await options()), [technicianA, technicianC]);
  });

  test('ignores expired payment holds', async () => {
    await insertBooking({
      status: 'PENDING_PAYMENT',
      expirySeconds: -300,
    });

    assert.equal((await options()).availableTechnicians.length, 3);
  });

  test('ignores cancelled bookings', async () => {
    await insertBooking({
      status: 'CANCELLED_ADMIN',
    });

    assert.equal((await options()).availableTechnicians.length, 3);
  });

  test('excludes an overlapping technician absence', async () => {
    await insertAbsence(technicianB, '09:00', '12:00');

    assert.deepEqual(availableIds(await options()), [technicianA, technicianC]);
  });

  test('ignores deleted technician absences', async () => {
    await insertAbsence(technicianB, '09:00', '12:00', true);

    assert.equal((await options()).availableTechnicians.length, 3);
  });

  test('combines technician absences and booking conflicts', async () => {
    await insertBooking();

    await insertAbsence(technicianC, '09:00', '17:00');

    assert.deepEqual(availableIds(await options()), [technicianA]);
  });

  test('returns no options when all technicians are occupied', async () => {
    await insertBooking({ technicianId: technicianA });
    await insertBooking({ technicianId: technicianB });
    await insertBooking({ technicianId: technicianC });

    assert.deepEqual(availableIds(await options()), []);
  });
});

describe('T-58.3 alternative availability security', () => {
  for (const role of ['CUSTOMER', 'TECHNICIAN', 'TECH_ADMIN', 'SUPER_ADMIN']) {
    test(`denies alternative availability to ${role}`, async () => {
      await assert.rejects(
        getReschedulingOptions(
          bookingId,
          proposedAppointment(),
          { id: randomUUID(), role },
          { db },
        ),
        ForbiddenError,
      );
    });
  }

  test('rejects an unauthenticated request', async () => {
    await assert.rejects(
      getReschedulingOptions(bookingId, proposedAppointment(), undefined, { db }),
      ForbiddenError,
    );
  });

  test('rejects an unknown booking', async () => {
    await assert.rejects(
      getReschedulingOptions(randomUUID(), proposedAppointment(), administrator, { db }),
      NotFoundError,
    );
  });

  test('rejects a completed booking', async () => {
    await db.query(
      `UPDATE pg_temp.booking
       SET status = 'COMPLETED'
       WHERE id = $1`,
      [bookingId],
    );

    await assert.rejects(options(), ConflictError);
  });

  test('rejects malformed appointment dates', async () => {
    await assert.rejects(options({ day: '2027-02-30' }), ValidationError);
  });

  test('rejects missing appointment times', async () => {
    await assert.rejects(options({ time: undefined }), ValidationError);
  });

  test('returns only permitted technician fields', async () => {
    const result = await options();

    for (const technician of result.availableTechnicians) {
      assert.deepEqual(Object.keys(technician).sort(), ['fullName', 'id']);
    }
  });

  test('excludes confidential booking and payment information', async () => {
    const result = JSON.stringify(await options());

    assert.doesNotMatch(result, /Synthetic confidential note|DEPOSIT_PAID|AB12CDE/);
  });

  test('ignores forged identity and booking parameters', async () => {
    const result = await options({
      actorId: randomUUID(),
      bookingId: randomUUID(),
      role: 'SUPER_ADMIN',
      technicianId: randomUUID(),
      status: 'COMPLETED',
    });

    assert.equal(result.bookingId, bookingId);
    assert.equal(result.availableTechnicians.length, 3);
  });

  test('preview does not modify the original booking', async () => {
    const beforeResult = await db.query('SELECT * FROM pg_temp.booking WHERE id = $1', [bookingId]);

    await options();

    const afterResult = await db.query('SELECT * FROM pg_temp.booking WHERE id = $1', [bookingId]);

    assert.deepEqual(afterResult.rows, beforeResult.rows);
  });
});
