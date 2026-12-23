/**
 * T-59.3 / #97
 * Administrator cancellation service tests.
 *
 * US-BK-13, BR-26, W-33.
 */

import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { describe, test } from 'node:test';

import { ConflictError, ForbiddenError, NotFoundError } from '../../../shared/errors.js';

import {
  getCancellationBooking,
  isCancellationEligible,
  requireCancellableBooking,
  requireCancellationAdmin,
} from '../cancellation-service.js';

const admin = {
  id: randomUUID(),
  role: 'GARAGE_ADMIN',
};

function createBooking(overrides = {}) {
  return {
    id: randomUUID(),
    day: '2026-12-28',
    start_at: new Date('2026-12-28T11:00:00.000Z'),
    end_at: new Date('2026-12-28T12:00:00.000Z'),
    service_name_snapshot: 'Basic Service',
    technician_id: randomUUID(),
    bay_number: 2,
    status: 'CONFIRMED',
    balance_status: 'DEPOSIT_PAID',
    registration_snapshot: null,
    vehicle_id: null,
    customer_id: null,
    admin_note: 'Private administrator information',
    ...overrides,
  };
}

function createDatabase(rows = []) {
  const calls = [];

  return {
    calls,

    async query(text, values) {
      calls.push({ text, values });

      return {
        rows,
        rowCount: rows.length,
      };
    },
  };
}

describe('T-59.3 administrator authorisation', () => {
  test('accepts a garage administrator', () => {
    assert.doesNotThrow(() => requireCancellationAdmin(admin));
  });

  for (const role of [
    'CUSTOMER',
    'TECHNICIAN',
    'TECH_ADMIN',
    'SUPER_ADMIN',
    'UNKNOWN',
    'garage_admin',
    'GARAGE_ADMIN ',
    '',
  ]) {
    test(`rejects role ${JSON.stringify(role)}`, () => {
      assert.throws(() => requireCancellationAdmin({ id: randomUUID(), role }), ForbiddenError);
    });
  }

  for (const [label, actor] of [
    ['missing actor', undefined],
    ['null actor', null],
    ['empty actor', {}],
    ['missing role', { id: randomUUID() }],
    ['missing identity', { role: 'GARAGE_ADMIN' }],
    ['empty identity', { id: '', role: 'GARAGE_ADMIN' }],
    ['numeric identity', { id: 123, role: 'GARAGE_ADMIN' }],
    ['invalid identity', { id: 'invalid', role: 'GARAGE_ADMIN' }],
    ['null identity', { id: null, role: 'GARAGE_ADMIN' }],
    ['array identity', { id: [], role: 'GARAGE_ADMIN' }],
  ]) {
    test(`rejects ${label}`, () => {
      assert.throws(() => requireCancellationAdmin(actor), ForbiddenError);
    });
  }
});

describe('T-59.3 cancellation eligibility', () => {
  for (const status of ['CONFIRMED', 'REASSIGNMENT_REQUIRED']) {
    test(`permits ${status} bookings`, () => {
      assert.equal(isCancellationEligible(status), true);

      assert.doesNotThrow(() => requireCancellableBooking({ status }));
    });
  }

  for (const status of [
    'PENDING_PAYMENT',
    'COMPLETED',
    'NO_SHOW',
    'CUSTOMER_CANCELLED',
    'CANCELLED_ADMIN',
    'EXPIRED',
    'UNRESOLVED',
    'UNKNOWN',
    'confirmed',
    '',
    null,
    undefined,
  ]) {
    test(`rejects status ${String(status)}`, () => {
      assert.equal(isCancellationEligible(status), false);

      assert.throws(() => requireCancellableBooking({ status }), ConflictError);
    });
  }

  test('rejects a missing booking object', () => {
    assert.throws(() => requireCancellableBooking(undefined), ConflictError);
  });

  test('rejects a booking without a status', () => {
    assert.throws(() => requireCancellableBooking({}), ConflictError);
  });

  test('permits an eligible historical appointment', () => {
    assert.doesNotThrow(() =>
      requireCancellableBooking({
        status: 'CONFIRMED',
        startAt: '2020-01-01T09:00:00.000Z',
      }),
    );
  });

  test('permits an eligible future appointment', () => {
    assert.doesNotThrow(() =>
      requireCancellableBooking({
        status: 'CONFIRMED',
        startAt: '2099-01-01T09:00:00.000Z',
      }),
    );
  });
});

describe('T-59.3 protected booking retrieval', () => {
  test('rejects unauthenticated access before database retrieval', async () => {
    const db = createDatabase();

    await assert.rejects(getCancellationBooking(randomUUID(), null, { db }), ForbiddenError);

    assert.equal(db.calls.length, 0);
  });

  for (const role of ['CUSTOMER', 'TECHNICIAN', 'TECH_ADMIN', 'SUPER_ADMIN']) {
    test(`prevents database retrieval by ${role}`, async () => {
      const db = createDatabase();

      await assert.rejects(
        getCancellationBooking(randomUUID(), { id: randomUUID(), role }, { db }),
        ForbiddenError,
      );

      assert.equal(db.calls.length, 0);
    });
  }

  test('checks authorisation before identifier validation', async () => {
    const db = createDatabase();

    await assert.rejects(
      getCancellationBooking(
        'invalid',
        {
          id: randomUUID(),
          role: 'TECHNICIAN',
        },
        { db },
      ),
      ForbiddenError,
    );

    assert.equal(db.calls.length, 0);
  });

  for (const [label, identifier] of [
    ['empty identifier', ''],
    ['malformed identifier', 'invalid'],
    ['null identifier', null],
    ['missing identifier', undefined],
    ['numeric identifier', 123],
    ['array identifier', []],
  ]) {
    test(`rejects ${label} before database access`, async () => {
      const db = createDatabase();

      await assert.rejects(getCancellationBooking(identifier, admin, { db }), NotFoundError);

      assert.equal(db.calls.length, 0);
    });
  }

  test('returns not found for an unknown booking', async () => {
    const db = createDatabase();

    await assert.rejects(getCancellationBooking(randomUUID(), admin, { db }), NotFoundError);

    assert.equal(db.calls.length, 1);
  });

  test('retrieves a confirmed booking', async () => {
    const booking = createBooking();
    const db = createDatabase([booking]);

    const result = await getCancellationBooking(booking.id, admin, { db });

    assert.equal(result.id, booking.id);
    assert.equal(result.status, 'CONFIRMED');
    assert.equal(db.calls.length, 1);
  });

  test('retrieves a flagged booking', async () => {
    const booking = createBooking({
      status: 'REASSIGNMENT_REQUIRED',
    });

    const db = createDatabase([booking]);

    const result = await getCancellationBooking(booking.id, admin, { db });

    assert.equal(result.status, 'REASSIGNMENT_REQUIRED');
  });

  test('uses a parameterised booking identifier', async () => {
    const booking = createBooking();
    const db = createDatabase([booking]);

    await getCancellationBooking(booking.id, admin, { db });

    assert.deepEqual(db.calls[0].values, [booking.id]);
    assert.match(db.calls[0].text, /\$1/);
    assert.equal(db.calls[0].text.includes(booking.id), false);
  });

  test('returns only permitted booking information', async () => {
    const booking = createBooking();
    const db = createDatabase([booking]);

    const result = await getCancellationBooking(booking.id, admin, { db });

    assert.deepEqual(result, {
      id: booking.id,
      day: '2026-12-28',
      startAt: '2026-12-28T11:00:00.000Z',
      endAt: '2026-12-28T12:00:00.000Z',
      serviceNameSnapshot: 'Basic Service',
      bayNumber: 2,
      status: 'CONFIRMED',
      balanceStatus: 'DEPOSIT_PAID',
    });
  });

  test('excludes private administrator notes', async () => {
    const booking = createBooking();
    const db = createDatabase([booking]);

    const result = await getCancellationBooking(booking.id, admin, { db });

    assert.equal(Object.hasOwn(result, 'adminNote'), false);
    assert.equal(JSON.stringify(result).includes(booking.admin_note), false);
  });

  test('excludes technician identifiers', async () => {
    const booking = createBooking();
    const db = createDatabase([booking]);

    const result = await getCancellationBooking(booking.id, admin, { db });

    assert.equal(Object.hasOwn(result, 'technicianId'), false);
  });

  test('excludes vehicle and registration information', async () => {
    const booking = createBooking({
      registration_snapshot: 'AB12CDE',
    });

    const db = createDatabase([booking]);

    const result = await getCancellationBooking(booking.id, admin, { db });

    assert.equal(Object.hasOwn(result, 'vehicle'), false);
    assert.equal(Object.hasOwn(result, 'registrationSnapshot'), false);
  });

  test('retrieval performs a read-only query', async () => {
    const booking = createBooking();
    const db = createDatabase([booking]);

    await getCancellationBooking(booking.id, admin, { db });

    assert.equal(db.calls.length, 1);
    assert.match(db.calls[0].text, /^\s*SELECT\b/i);
    assert.doesNotMatch(db.calls[0].text, /\b(INSERT|UPDATE|DELETE|TRUNCATE)\b/i);
  });

  test('propagates database failures', async () => {
    const failure = new Error('Simulated database failure');

    const db = {
      async query() {
        throw failure;
      },
    };

    await assert.rejects(
      getCancellationBooking(randomUUID(), admin, { db }),
      (error) => error === failure,
    );
  });

  for (const status of [
    'PENDING_PAYMENT',
    'COMPLETED',
    'NO_SHOW',
    'CUSTOMER_CANCELLED',
    'CANCELLED_ADMIN',
    'EXPIRED',
    'UNRESOLVED',
  ]) {
    test(`rejects retrieved ${status} bookings`, async () => {
      const booking = createBooking({ status });
      const db = createDatabase([booking]);

      await assert.rejects(getCancellationBooking(booking.id, admin, { db }), ConflictError);

      assert.equal(db.calls.length, 1);
    });
  }
});
