// T-58.3, US-BK-12, BR-03, BR-35, BR-47, W-32, #96
// Cross-module integration tests for technician reassignment options.

import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { after, before, beforeEach, describe, test } from 'node:test';

import { pool } from '../../../shared/db.js';
import { ConflictError, ForbiddenError, NotFoundError } from '../../../shared/errors.js';

import { getReassignmentOptions } from '../reassignment-options.js';

const administrator = {
  id: randomUUID(),
  role: 'GARAGE_ADMIN',
};

const technicianA = randomUUID();
const technicianB = randomUUID();
const technicianC = randomUUID();

const bookingId = randomUUID();

let db;

before(async () => {
  db = await pool.connect();

  const { rows } = await db.query('SELECT current_database() AS database_name');

  assert.equal(rows[0].database_name, 'garage_test', 'Integration tests must use garage_test.');

  await db.query('BEGIN');

  await db.query(`
    CREATE TEMP TABLE app_user (
      id uuid PRIMARY KEY,
      role text NOT NULL,
      status text NOT NULL
    ) ON COMMIT DROP;

    CREATE TEMP TABLE staff_profile (
      user_id uuid PRIMARY KEY,
      full_name text NOT NULL
    ) ON COMMIT DROP;

    CREATE TEMP TABLE technician_unavailability (
      technician_id uuid NOT NULL,
      start_at timestamptz NOT NULL,
      end_at timestamptz NOT NULL,
      deleted_at timestamptz
    ) ON COMMIT DROP;

    CREATE TEMP TABLE booking (
      id uuid PRIMARY KEY,
      day date NOT NULL,
      start_at timestamptz NOT NULL,
      end_at timestamptz NOT NULL,
      service_name_snapshot text NOT NULL,
      technician_id uuid,
      bay_number integer,
      status text NOT NULL,
      balance_status text,
      registration_snapshot text,
      vehicle_id uuid,
      customer_id uuid,
      admin_note text,
      expires_at timestamptz
    ) ON COMMIT DROP;
  `);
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

async function insertTechnician(id, fullName, status = 'ACTIVE', role = 'TECHNICIAN') {
  await db.query(
    `INSERT INTO pg_temp.app_user (id, role, status)
     VALUES ($1, $2, $3)`,
    [id, role, status],
  );

  await db.query(
    `INSERT INTO pg_temp.staff_profile (user_id, full_name)
     VALUES ($1, $2)`,
    [id, fullName],
  );
}

async function insertBooking({
  id = randomUUID(),
  technicianId = technicianA,
  status = 'CONFIRMED',
  day = '2099-01-12',
  start = '10:00',
  end = '11:00',
  expirySeconds = null,
} = {}) {
  await db.query(
    `INSERT INTO pg_temp.booking (
       id, day, start_at, end_at,
       service_name_snapshot, technician_id,
       bay_number, status, balance_status,
       registration_snapshot, admin_note, expires_at
     )
     VALUES (
       $1,
       $2::date,
       ($2::date + $3::time) AT TIME ZONE 'UTC',
       ($2::date + $4::time) AT TIME ZONE 'UTC',
       'Synthetic Service',
       $5,
       1,
       $6,
       'DEPOSIT_PAID',
       'AB12CDE',
       'Synthetic private administrator note',
       CASE
         WHEN $7::integer IS NULL THEN NULL
         ELSE now() + ($7::integer * interval '1 second')
       END
     )`,
    [id, day, start, end, technicianId, status, expirySeconds],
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
       ('2099-01-12'::date + $2::time) AT TIME ZONE 'UTC',
       ('2099-01-12'::date + $3::time) AT TIME ZONE 'UTC',
       CASE WHEN $4::boolean THEN now() ELSE NULL END
     )`,
    [technicianId, start, end, deleted],
  );
}

beforeEach(async () => {
  await db.query(`
    TRUNCATE
      pg_temp.booking,
      pg_temp.app_user,
      pg_temp.staff_profile,
      pg_temp.technician_unavailability
  `);

  await insertTechnician(technicianA, 'Technician A');
  await insertTechnician(technicianB, 'Technician B');
  await insertTechnician(technicianC, 'Technician C');

  await insertBooking({ id: bookingId });
});

async function options() {
  return getReassignmentOptions(bookingId, administrator, { db });
}

function availableIds(result) {
  return result.availableTechnicians.map((technician) => technician.id);
}

describe('T-58.3 live technician availability', () => {
  test('retrieves all available active technicians', async () => {
    assert.deepEqual(availableIds(await options()), [technicianA, technicianB, technicianC]);
  });

  test('returns the selected booking details', async () => {
    const result = await options();

    assert.equal(result.booking.id, bookingId);
    assert.equal(result.booking.day, '2099-01-12');
    assert.equal(result.booking.status, 'CONFIRMED');
    assert.equal(result.booking.technicianId, technicianA);
    assert.equal(result.booking.bayNumber, 1);
    assert.equal(result.booking.serviceNameSnapshot, 'Synthetic Service');
  });

  test('accepts a booking requiring reassignment', async () => {
    await db.query(
      `UPDATE pg_temp.booking
       SET status = 'REASSIGNMENT_REQUIRED'
       WHERE id = $1`,
      [bookingId],
    );

    const result = await options();

    assert.equal(result.booking.status, 'REASSIGNMENT_REQUIRED');
    assert.equal(result.availableTechnicians.length, 3);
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

  test('excludes staff without the technician role', async () => {
    await insertTechnician(randomUUID(), 'Garage Administrator', 'ACTIVE', 'GARAGE_ADMIN');

    assert.deepEqual(availableIds(await options()), [technicianA, technicianB, technicianC]);
  });

  test('returns an empty list when all technicians are inactive', async () => {
    await db.query(`
      UPDATE pg_temp.app_user SET status = 'DISABLED'
    `);

    assert.deepEqual(availableIds(await options()), []);
  });
});

describe('T-58.3 live booking conflict detection', () => {
  test('excludes technicians with confirmed overlapping bookings', async () => {
    await insertBooking({ technicianId: technicianB });

    assert.deepEqual(availableIds(await options()), [technicianA, technicianC]);
  });

  test('excludes technicians with flagged overlapping bookings', async () => {
    await insertBooking({
      technicianId: technicianB,
      status: 'REASSIGNMENT_REQUIRED',
    });

    assert.deepEqual(availableIds(await options()), [technicianA, technicianC]);
  });

  test('excludes technicians with partial overlaps', async () => {
    await insertBooking({
      technicianId: technicianB,
      start: '09:30',
      end: '10:30',
    });

    assert.deepEqual(availableIds(await options()), [technicianA, technicianC]);
  });

  test('allows appointments ending at the requested start', async () => {
    await insertBooking({
      technicianId: technicianB,
      start: '09:00',
      end: '10:00',
    });

    assert.equal((await options()).availableTechnicians.length, 3);
  });

  test('allows appointments starting at the requested end', async () => {
    await insertBooking({
      technicianId: technicianB,
      start: '11:00',
      end: '12:00',
    });

    assert.equal((await options()).availableTechnicians.length, 3);
  });

  test('ignores bookings on another date', async () => {
    await insertBooking({
      technicianId: technicianB,
      day: '2099-01-13',
    });

    assert.equal((await options()).availableTechnicians.length, 3);
  });

  test('excludes the current booking from conflict detection', async () => {
    assert.ok(availableIds(await options()).includes(technicianA));
  });

  test('detects a separate conflict for the existing technician', async () => {
    await insertBooking({ technicianId: technicianA });

    assert.deepEqual(availableIds(await options()), [technicianB, technicianC]);
  });
});

describe('T-58.3 live payment hold integration', () => {
  test('excludes a technician with an unexpired payment hold', async () => {
    await insertBooking({
      technicianId: technicianB,
      status: 'PENDING_PAYMENT',
      expirySeconds: 300,
    });

    assert.deepEqual(availableIds(await options()), [technicianA, technicianC]);
  });

  test('allows a technician following payment hold expiry', async () => {
    await insertBooking({
      technicianId: technicianB,
      status: 'PENDING_PAYMENT',
      expirySeconds: -300,
    });

    assert.equal((await options()).availableTechnicians.length, 3);
  });

  test('allows a technician at the exact hold expiry boundary', async () => {
    await insertBooking({
      technicianId: technicianB,
      status: 'PENDING_PAYMENT',
      expirySeconds: 0,
    });

    assert.equal((await options()).availableTechnicians.length, 3);
  });

  for (const status of [
    'COMPLETED',
    'CUSTOMER_CANCELLED',
    'CANCELLED_ADMIN',
    'NO_SHOW',
    'EXPIRED',
    'UNRESOLVED',
  ]) {
    test(`ignores ${status} bookings when calculating availability`, async () => {
      await insertBooking({
        technicianId: technicianB,
        status,
      });

      assert.equal((await options()).availableTechnicians.length, 3);
    });
  }
});

describe('T-58.3 live technician unavailability integration', () => {
  test('excludes a technician with a full-day absence', async () => {
    await insertAbsence(technicianB, '09:00', '17:00');

    assert.deepEqual(availableIds(await options()), [technicianA, technicianC]);
  });

  test('excludes a technician with a partial absence', async () => {
    await insertAbsence(technicianB, '10:30', '12:00');

    assert.deepEqual(availableIds(await options()), [technicianA, technicianC]);
  });

  test('ignores deleted unavailability records', async () => {
    await insertAbsence(technicianB, '09:00', '17:00', true);

    assert.equal((await options()).availableTechnicians.length, 3);
  });

  test('allows an absence ending at the requested start', async () => {
    await insertAbsence(technicianB, '09:00', '10:00');

    assert.equal((await options()).availableTechnicians.length, 3);
  });

  test('combines active bookings and technician absences', async () => {
    await insertBooking({ technicianId: technicianB });

    await insertAbsence(technicianC, '09:00', '17:00');

    assert.deepEqual(availableIds(await options()), [technicianA]);
  });

  test('returns no options when every technician is unavailable', async () => {
    await insertAbsence(technicianA, '09:00', '17:00');
    await insertAbsence(technicianB, '09:00', '17:00');
    await insertAbsence(technicianC, '09:00', '17:00');

    assert.deepEqual(availableIds(await options()), []);
  });
});

describe('T-58.3 integrated authorisation and eligibility', () => {
  for (const role of ['CUSTOMER', 'TECHNICIAN', 'TECH_ADMIN', 'SUPER_ADMIN']) {
    test(`denies reassignment options to ${role}`, async () => {
      await assert.rejects(
        getReassignmentOptions(bookingId, { id: randomUUID(), role }, { db }),
        ForbiddenError,
      );
    });
  }

  test('rejects unauthenticated requests', async () => {
    await assert.rejects(getReassignmentOptions(bookingId, undefined, { db }), ForbiddenError);
  });

  test('rejects a missing booking', async () => {
    await assert.rejects(
      getReassignmentOptions(randomUUID(), administrator, { db }),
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
});

describe('T-58.3 integrated data minimisation', () => {
  test('returns only permitted technician fields', async () => {
    const result = await options();

    for (const technician of result.availableTechnicians) {
      assert.deepEqual(Object.keys(technician).sort(), ['fullName', 'id']);
    }
  });

  test('returns only permitted booking fields', async () => {
    const result = await options();

    assert.deepEqual(Object.keys(result.booking).sort(), [
      'bayNumber',
      'day',
      'endAt',
      'id',
      'serviceNameSnapshot',
      'startAt',
      'status',
      'technicianId',
    ]);
  });

  test('excludes private administrator notes and financial data', async () => {
    const result = JSON.stringify(await options());

    assert.doesNotMatch(result, /Synthetic private administrator note|DEPOSIT_PAID|AB12CDE/);
  });
});
