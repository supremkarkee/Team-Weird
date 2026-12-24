// T-58.3, US-BK-12, BR-35, BR-47, W-32, #96
// Verify active booking searches and payment hold expiry.
// Uses an isolated PostgreSQL temporary table on garage_test.

import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { after, before, beforeEach, describe, test } from 'node:test';

import { pool } from '../../../shared/db.js';
import { ForbiddenError, ValidationError } from '../../../shared/errors.js';
import * as bookings from '../index.js';

const administrator = {
  id: randomUUID(),
  role: 'GARAGE_ADMIN',
};

const technicianA = randomUUID();
const technicianB = randomUUID();

let db;

before(async () => {
  db = await pool.connect();

  const { rows } = await db.query('SELECT current_database() AS database_name');

  assert.equal(rows[0].database_name, 'garage_test', 'Active booking tests must use garage_test.');

  await db.query('BEGIN');

  await db.query(`
    CREATE TEMP TABLE booking (
      id uuid PRIMARY KEY,
      day date NOT NULL,
      start_at timestamptz NOT NULL,
      end_at timestamptz NOT NULL,
      service_name_snapshot text NOT NULL,
      technician_id uuid NOT NULL,
      bay_number integer NOT NULL,
      status text NOT NULL,
      balance_status text,
      registration_snapshot text,
      expires_at timestamptz
    ) ON COMMIT DROP
  `);
});

beforeEach(async () => {
  await db.query('TRUNCATE pg_temp.booking');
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

async function insertBooking({
  status = 'CONFIRMED',
  technicianId = technicianA,
  day = '2099-01-12',
  start = '10:00',
  bayNumber = 1,
  expirySeconds = null,
} = {}) {
  const id = randomUUID();

  await db.query(
    `INSERT INTO pg_temp.booking (
       id,
       day,
       start_at,
       end_at,
       service_name_snapshot,
       technician_id,
       bay_number,
       status,
       balance_status,
       registration_snapshot,
       expires_at
     )
     VALUES (
       $1,
       $2::date,
       ($2::date + $3::time) AT TIME ZONE 'UTC',
       (($2::date + $3::time) AT TIME ZONE 'UTC') + interval '1 hour',
       'Synthetic Service',
       $4,
       $5,
       $6,
       'DEPOSIT_PAID',
       'AB12CDE',
       CASE
         WHEN $7::integer IS NULL THEN NULL
         ELSE now() + ($7::integer * interval '1 second')
       END
     )`,
    [id, day, start, technicianId, bayNumber, status, expirySeconds],
  );

  return id;
}

async function activeSearch(filters = {}) {
  return bookings.find(filters, administrator, {
    db,
    activeOnly: true,
  });
}

function ids(records) {
  return records.map((record) => record.id);
}

describe('T-58.3 active booking status filtering', () => {
  for (const status of ['CONFIRMED', 'REASSIGNMENT_REQUIRED']) {
    test(`includes ${status} bookings`, async () => {
      const id = await insertBooking({ status });

      assert.deepEqual(ids(await activeSearch()), [id]);
    });
  }

  for (const status of [
    'COMPLETED',
    'NO_SHOW',
    'CUSTOMER_CANCELLED',
    'CANCELLED_ADMIN',
    'EXPIRED',
    'UNRESOLVED',
  ]) {
    test(`excludes ${status} bookings`, async () => {
      await insertBooking({ status });

      assert.deepEqual(await activeSearch(), []);
    });
  }

  test('returns an empty list when no bookings exist', async () => {
    assert.deepEqual(await activeSearch(), []);
  });
});

describe('T-58.3 payment hold expiry', () => {
  test('includes an unexpired payment hold', async () => {
    const id = await insertBooking({
      status: 'PENDING_PAYMENT',
      expirySeconds: 300,
    });

    assert.deepEqual(ids(await activeSearch()), [id]);
  });

  test('excludes an expired payment hold', async () => {
    await insertBooking({
      status: 'PENDING_PAYMENT',
      expirySeconds: -300,
    });

    assert.deepEqual(await activeSearch(), []);
  });

  test('excludes a payment hold at its exact expiry boundary', async () => {
    await insertBooking({
      status: 'PENDING_PAYMENT',
      expirySeconds: 0,
    });

    assert.deepEqual(await activeSearch(), []);
  });

  test('includes a payment hold one second before expiry', async () => {
    const id = await insertBooking({
      status: 'PENDING_PAYMENT',
      expirySeconds: 1,
    });

    assert.deepEqual(ids(await activeSearch()), [id]);
  });

  test('excludes a payment hold one second after expiry', async () => {
    await insertBooking({
      status: 'PENDING_PAYMENT',
      expirySeconds: -1,
    });

    assert.deepEqual(await activeSearch(), []);
  });

  test('excludes a pending payment without an expiry timestamp', async () => {
    await insertBooking({
      status: 'PENDING_PAYMENT',
      expirySeconds: null,
    });

    assert.deepEqual(await activeSearch(), []);
  });

  test('does not exclude confirmed bookings with historical expiry values', async () => {
    const id = await insertBooking({
      status: 'CONFIRMED',
      expirySeconds: -300,
    });

    assert.deepEqual(ids(await activeSearch()), [id]);
  });

  test('distinguishes expired and unexpired payment holds', async () => {
    const active = await insertBooking({
      status: 'PENDING_PAYMENT',
      expirySeconds: 300,
    });

    await insertBooking({
      status: 'PENDING_PAYMENT',
      expirySeconds: -300,
      start: '12:00',
    });

    assert.deepEqual(ids(await activeSearch()), [active]);
  });
});

describe('T-58.3 combined booking filters', () => {
  test('restricts active bookings to a selected day', async () => {
    const matching = await insertBooking({
      day: '2099-01-12',
    });

    await insertBooking({
      day: '2099-01-13',
    });

    const result = await activeSearch({
      fromDay: '2099-01-12',
      toDay: '2099-01-12',
    });

    assert.deepEqual(ids(result), [matching]);
  });

  test('combines active booking and technician filters', async () => {
    const matching = await insertBooking({
      technicianId: technicianA,
    });

    await insertBooking({
      technicianId: technicianB,
      bayNumber: 2,
    });

    const result = await activeSearch({
      technicianId: technicianA,
    });

    assert.deepEqual(ids(result), [matching]);
  });

  test('combines active booking and bay filters', async () => {
    const matching = await insertBooking({
      bayNumber: 1,
    });

    await insertBooking({
      bayNumber: 2,
      technicianId: technicianB,
    });

    const result = await activeSearch({
      bayNumber: 1,
    });

    assert.deepEqual(ids(result), [matching]);
  });

  test('combines active booking and confirmed status filters', async () => {
    const confirmed = await insertBooking();

    await insertBooking({
      status: 'REASSIGNMENT_REQUIRED',
      start: '12:00',
    });

    const result = await activeSearch({
      status: 'CONFIRMED',
    });

    assert.deepEqual(ids(result), [confirmed]);
  });

  test('returns no completed bookings when activeOnly is enabled', async () => {
    await insertBooking({
      status: 'COMPLETED',
    });

    const result = await activeSearch({
      status: 'COMPLETED',
    });

    assert.deepEqual(result, []);
  });

  test('preserves reassignment priority ordering', async () => {
    const confirmed = await insertBooking({
      start: '09:00',
    });

    const flagged = await insertBooking({
      status: 'REASSIGNMENT_REQUIRED',
      start: '14:00',
    });

    assert.deepEqual(ids(await activeSearch()), [flagged, confirmed]);
  });
});

describe('T-58.3 backwards compatibility', () => {
  test('default search continues to return completed bookings', async () => {
    const id = await insertBooking({
      status: 'COMPLETED',
    });

    const result = await bookings.find({}, administrator, { db });

    assert.deepEqual(ids(result), [id]);
  });

  test('explicitly disabling activeOnly preserves existing behaviour', async () => {
    const id = await insertBooking({
      status: 'CANCELLED_ADMIN',
    });

    const result = await bookings.find({}, administrator, {
      db,
      activeOnly: false,
    });

    assert.deepEqual(ids(result), [id]);
  });

  test('default search continues to return expired payment holds', async () => {
    const id = await insertBooking({
      status: 'PENDING_PAYMENT',
      expirySeconds: -300,
    });

    const result = await bookings.find({}, administrator, { db });

    assert.deepEqual(ids(result), [id]);
  });

  test('activeOnly must be explicitly enabled with boolean true', async () => {
    const id = await insertBooking({
      status: 'COMPLETED',
    });

    const result = await bookings.find({}, administrator, {
      db,
      activeOnly: 'true',
    });

    assert.deepEqual(ids(result), [id]);
  });
});

describe('T-58.3 active booking search security', () => {
  for (const role of ['CUSTOMER', 'TECHNICIAN', 'TECH_ADMIN', 'SUPER_ADMIN']) {
    test(`denies active booking searches to ${role}`, async () => {
      await assert.rejects(
        bookings.find({}, { id: randomUUID(), role }, { db, activeOnly: true }),
        ForbiddenError,
      );
    });
  }

  test('rejects an unauthenticated active booking search', async () => {
    await assert.rejects(
      bookings.find({}, undefined, {
        db,
        activeOnly: true,
      }),
      ForbiddenError,
    );
  });

  test('rejects activeOnly supplied through browser filters', async () => {
    await assert.rejects(
      bookings.find({ activeOnly: true }, administrator, { db }),
      ValidationError,
    );
  });

  test('rejects an invalid status filter', async () => {
    await assert.rejects(activeSearch({ status: 'INVALID_STATUS' }), ValidationError);
  });

  test('rejects an invalid technician identifier', async () => {
    await assert.rejects(activeSearch({ technicianId: 'invalid' }), ValidationError);
  });
});
