/**
 * T-67.4 protected goodwill booking retrieval regression tests.
 *
 * US-BK-14, BR-27, MS-BK-09, W-38
 */

import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { describe, test } from 'node:test';

import { getGoodwillBooking } from '../goodwill-service.js';

import { ConflictError, ForbiddenError, NotFoundError } from '../../../shared/errors.js';

const bookingId = randomUUID();

const admin = Object.freeze({
  id: randomUUID(),
  role: 'GARAGE_ADMIN',
});

function createBooking(overrides = {}) {
  return {
    id: bookingId,
    day: '2026-12-23',
    start_at: new Date('2026-12-23T10:00:00.000Z'),
    end_at: new Date('2026-12-23T11:00:00.000Z'),
    service_name_snapshot: 'Basic Service',
    technician_id: randomUUID(),
    bay_number: 2,
    status: 'COMPLETED',
    balance_status: 'SETTLED',
    registration_snapshot: 'SYNTHETIC',
    vehicle_id: null,
    customer_id: null,
    admin_note: 'Private administrator information',
    ...overrides,
  };
}

function createDatabase(row) {
  const queries = [];

  return {
    queries,

    async query(sql, parameters) {
      queries.push({ sql, parameters });

      return {
        rows: row ? [row] : [],
        rowCount: row ? 1 : 0,
      };
    },
  };
}

async function retrieve(overrides = {}) {
  const db = createDatabase(createBooking(overrides));

  return getGoodwillBooking(bookingId, admin, { db });
}

describe('T-67.4 protected goodwill booking access', () => {
  for (const role of ['CUSTOMER', 'TECHNICIAN', 'TECH_ADMIN', 'SUPER_ADMIN', 'UNKNOWN']) {
    test(`prevents database access by ${role}`, async () => {
      const db = createDatabase(createBooking());

      await assert.rejects(
        getGoodwillBooking(bookingId, { id: randomUUID(), role }, { db }),
        ForbiddenError,
      );

      assert.equal(db.queries.length, 0);
    });
  }

  const invalidActors = [
    ['missing actor', undefined],
    ['null actor', null],
    ['empty actor', {}],
    ['missing identity', { role: 'GARAGE_ADMIN' }],
    ['malformed identity', { ...admin, id: 'invalid' }],
  ];

  for (const [label, actor] of invalidActors) {
    test(`rejects ${label} before database access`, async () => {
      const db = createDatabase(createBooking());

      await assert.rejects(getGoodwillBooking(bookingId, actor, { db }), ForbiddenError);

      assert.equal(db.queries.length, 0);
    });
  }

  const invalidIdentifiers = [
    ['empty identifier', ''],
    ['missing identifier', undefined],
    ['null identifier', null],
    ['malformed identifier', 'invalid'],
    ['numeric identifier', 123],
    ['array identifier', [bookingId]],
    ['object identifier', { id: bookingId }],
  ];

  for (const [label, identifier] of invalidIdentifiers) {
    test(`rejects ${label} before database access`, async () => {
      const db = createDatabase(createBooking());

      await assert.rejects(getGoodwillBooking(identifier, admin, { db }), NotFoundError);

      assert.equal(db.queries.length, 0);
    });
  }

  test('checks authorisation before booking identifiers', async () => {
    const db = createDatabase(createBooking());

    await assert.rejects(getGoodwillBooking('invalid', null, { db }), ForbiddenError);

    assert.equal(db.queries.length, 0);
  });

  test('returns not found for an unknown booking', async () => {
    const db = createDatabase(null);

    await assert.rejects(getGoodwillBooking(bookingId, admin, { db }), NotFoundError);

    assert.equal(db.queries.length, 1);
  });
});

describe('T-67.4 goodwill booking status enforcement', () => {
  for (const status of ['COMPLETED', 'NO_SHOW', 'UNRESOLVED']) {
    test(`retrieves ${status} booking information`, async () => {
      const result = await retrieve({ status });

      assert.equal(result.status, status);
      assert.equal(result.id, bookingId);
    });
  }

  for (const status of [
    'CONFIRMED',
    'REASSIGNMENT_REQUIRED',
    'PENDING_PAYMENT',
    'CUSTOMER_CANCELLED',
    'CANCELLED_ADMIN',
    'EXPIRED',
    'UNKNOWN',
  ]) {
    test(`rejects retrieved ${status} bookings`, async () => {
      const db = createDatabase(createBooking({ status }));

      await assert.rejects(getGoodwillBooking(bookingId, admin, { db }), ConflictError);

      assert.equal(db.queries.length, 1);
    });
  }
});

describe('T-67.4 restricted booking summary', () => {
  test('returns exactly the permitted summary fields', async () => {
    const result = await retrieve();

    assert.deepEqual(
      Object.keys(result).sort(),
      [
        'id',
        'day',
        'startAt',
        'endAt',
        'serviceNameSnapshot',
        'bayNumber',
        'status',
        'balanceStatus',
      ].sort(),
    );
  });

  test('preserves the booking identifier', async () => {
    assert.equal((await retrieve()).id, bookingId);
  });

  test('preserves the appointment date', async () => {
    assert.equal((await retrieve()).day, '2026-12-23');
  });

  test('preserves the appointment start instant', async () => {
    assert.equal((await retrieve()).startAt, '2026-12-23T10:00:00.000Z');
  });

  test('preserves the appointment end instant', async () => {
    assert.equal((await retrieve()).endAt, '2026-12-23T11:00:00.000Z');
  });

  test('preserves the booked service snapshot', async () => {
    const result = await retrieve({
      service_name_snapshot: 'Comprehensive Service',
    });

    assert.equal(result.serviceNameSnapshot, 'Comprehensive Service');
  });

  test('preserves the service bay', async () => {
    assert.equal((await retrieve()).bayNumber, 2);
  });

  for (const balanceStatus of ['SETTLED', 'DEPOSIT_PAID', 'OUTSTANDING']) {
    test(`preserves ${balanceStatus} payment information`, async () => {
      const result = await retrieve({
        balance_status: balanceStatus,
      });

      assert.equal(result.balanceStatus, balanceStatus);
    });
  }

  test('excludes private administrator notes', async () => {
    const result = await retrieve();

    assert.equal(Object.hasOwn(result, 'adminNote'), false);

    assert.equal(JSON.stringify(result).includes('Private administrator information'), false);
  });

  test('excludes technician identifiers', async () => {
    const technicianId = randomUUID();

    const result = await retrieve({
      technician_id: technicianId,
    });

    assert.equal(JSON.stringify(result).includes(technicianId), false);
  });

  test('excludes customer identifiers', async () => {
    const customerId = randomUUID();

    const result = await retrieve({
      customer_id: customerId,
    });

    assert.equal(JSON.stringify(result).includes(customerId), false);
  });

  test('excludes vehicle registration information', async () => {
    const result = await retrieve();

    assert.equal(JSON.stringify(result).includes('SYNTHETIC'), false);
  });

  test('excludes the vehicle object', async () => {
    assert.equal(Object.hasOwn(await retrieve(), 'vehicle'), false);
  });

  test('does not mutate the supplied booking record', async () => {
    const row = createBooking();
    const original = structuredClone(row);

    const db = createDatabase(row);

    await getGoodwillBooking(bookingId, admin, { db });

    assert.deepEqual(row, original);
  });
});

describe('T-67.4 booking query integrity', () => {
  test('uses a parameterised booking identifier', async () => {
    const db = createDatabase(createBooking());

    await getGoodwillBooking(bookingId, admin, { db });

    assert.equal(db.queries.length, 1);

    const { sql, parameters } = db.queries[0];

    assert.deepEqual(parameters, [bookingId]);
    assert.match(sql, /\$1/);
    assert.equal(sql.includes(bookingId), false);
  });

  test('performs a read-only booking query', async () => {
    const db = createDatabase(createBooking());

    await getGoodwillBooking(bookingId, admin, { db });

    const { sql } = db.queries[0];

    assert.match(sql, /^\s*SELECT\b/i);

    assert.doesNotMatch(sql, /\b(INSERT|UPDATE|DELETE|TRUNCATE)\b/i);
  });

  test('propagates database failures', async () => {
    const failure = new Error('Synthetic database failure');

    const db = {
      async query() {
        throw failure;
      },
    };

    await assert.rejects(
      getGoodwillBooking(bookingId, admin, { db }),
      (error) => error === failure,
    );
  });
});
