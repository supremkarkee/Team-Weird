import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { describe, test } from 'node:test';

import { ForbiddenError, NotFoundError, ConflictError } from '../../../shared/errors.js';

import { getSettlementBooking } from '../manual-settlement-service.js';

function administrator() {
  return {
    id: randomUUID(),
    role: 'GARAGE_ADMIN',
  };
}

function bookingRow(overrides = {}) {
  return {
    id: randomUUID(),
    day: '2026-12-28',
    start_at: new Date('2026-12-28T11:00:00Z'),
    end_at: new Date('2026-12-28T12:00:00Z'),
    service_name_snapshot: 'Basic Service',
    technician_id: randomUUID(),
    bay_number: 2,
    status: 'COMPLETED',
    balance_status: 'OUTSTANDING',
    registration_snapshot: 'TEST123',
    customer_id: randomUUID(),
    vehicle_id: randomUUID(),
    admin_note: 'Private administrator note',
    deposit_pence: 600,
    balance_pence: 5400,
    price_pence_snapshot: 6000,
    gateway_tx_ref: 'private-gateway-reference',
    gateway_payment_token_encrypted: 'private-token',
    ...overrides,
  };
}

function database(row) {
  const calls = [];

  return {
    calls,

    async query(sql, parameters) {
      calls.push({ sql, parameters });

      if (/\bFROM\s+vehicle\b/i.test(sql)) {
        const vehicle = row?.vehicle_id
          ? {
              id: row.vehicle_id,
              owner_id: row.customer_id,
              registration_number: 'TEST123',
              make: 'Ford',
              model: 'Focus',
              manufacture_year: 2019,
              fuel_type: 'PETROL',
              transmission: 'MANUAL',
              last_known_mileage: 42000,
              vin: 'TEST1234567890123',
            }
          : null;

        return {
          rows: vehicle ? [vehicle] : [],
          rowCount: vehicle ? 1 : 0,
        };
      }

      return {
        rows: row ? [row] : [],
        rowCount: row ? 1 : 0,
      };
    },
  };
}

describe('T-68.4 settlement service access control', () => {
  for (const role of [
    'CUSTOMER',
    'TECHNICIAN',
    'TECH_ADMIN',
    'SUPER_ADMIN',
    'UNKNOWN',
    'garage_admin',
    '',
  ]) {
    test(`rejects ${role || 'empty role'} before database access`, async () => {
      const db = database(bookingRow());

      await assert.rejects(
        getSettlementBooking(randomUUID(), { id: randomUUID(), role }, { db }),
        ForbiddenError,
      );

      assert.equal(db.calls.length, 0);
    });
  }

  for (const [description, actor] of [
    ['missing actor', undefined],
    ['null actor', null],
    ['empty actor', {}],
    ['missing identity', { role: 'GARAGE_ADMIN' }],
    ['malformed identity', { role: 'GARAGE_ADMIN', id: 'invalid' }],
    ['numeric identity', { role: 'GARAGE_ADMIN', id: 123 }],
  ]) {
    test(`rejects ${description} without querying bookings`, async () => {
      const db = database(bookingRow());

      await assert.rejects(getSettlementBooking(randomUUID(), actor, { db }), ForbiddenError);

      assert.equal(db.calls.length, 0);
    });
  }

  test('authorisation takes precedence over booking validation', async () => {
    const db = database(null);

    await assert.rejects(getSettlementBooking('invalid', null, { db }), ForbiddenError);

    assert.equal(db.calls.length, 0);
  });
});

describe('T-68.4 settlement booking identifier handling', () => {
  for (const [description, value] of [
    ['empty identifier', ''],
    ['whitespace identifier', '   '],
    ['malformed identifier', 'invalid'],
    ['null identifier', null],
    ['missing identifier', undefined],
    ['numeric identifier', 123],
    ['array identifier', [randomUUID()]],
    ['object identifier', { id: randomUUID() }],
  ]) {
    test(`rejects ${description} before retrieval`, async () => {
      const db = database(null);

      await assert.rejects(getSettlementBooking(value, administrator(), { db }), NotFoundError);

      assert.equal(db.calls.length, 0);
    });
  }

  test('returns not found for an unknown booking', async () => {
    const db = database(null);

    await assert.rejects(
      getSettlementBooking(randomUUID(), administrator(), { db }),
      NotFoundError,
    );

    assert.equal(db.calls.length, 1);
  });
});

describe('T-68.4 outstanding balance retrieval', () => {
  test('returns the eligible booking summary', async () => {
    const row = bookingRow();
    const db = database(row);

    const result = await getSettlementBooking(row.id, administrator(), { db });

    assert.deepEqual(result, {
      id: row.id,
      day: row.day,
      startAt: row.start_at.toISOString(),
      endAt: row.end_at.toISOString(),
      serviceNameSnapshot: row.service_name_snapshot,
      bayNumber: row.bay_number,
      status: row.status,
      balanceStatus: row.balance_status,
    });
  });

  for (const status of [
    'AWAITING_DEPOSIT',
    'DEPOSIT_PAID',
    'SETTLED',
    'UNKNOWN',
    null,
    undefined,
  ]) {
    test(`rejects balance status ${String(status)}`, async () => {
      const row = bookingRow({
        balance_status: status,
      });

      const db = database(row);

      await assert.rejects(getSettlementBooking(row.id, administrator(), { db }), ConflictError);

      assert.equal(db.calls.length, 2);
      assert.match(db.calls[0].sql, /\bFROM\s+booking\b/i);
      assert.match(db.calls[1].sql, /\bFROM\s+vehicle\b/i);
    });
  }

  test('uses the stored balance status despite actor overrides', async () => {
    const row = bookingRow({
      balance_status: 'SETTLED',
    });

    const db = database(row);

    await assert.rejects(
      getSettlementBooking(
        row.id,
        {
          ...administrator(),
          balanceStatus: 'OUTSTANDING',
          eligible: true,
        },
        { db },
      ),
      ConflictError,
    );
  });

  test('preserves historical appointment information', async () => {
    const row = bookingRow({
      day: '2020-01-06',
      start_at: new Date('2020-01-06T09:00:00Z'),
      end_at: new Date('2020-01-06T10:00:00Z'),
    });

    const result = await getSettlementBooking(row.id, administrator(), { db: database(row) });

    assert.equal(result.day, '2020-01-06');
    assert.equal(result.startAt, row.start_at.toISOString());
    assert.equal(result.endAt, row.end_at.toISOString());
  });
});

describe('T-68.4 restricted settlement information', () => {
  for (const field of [
    'customerId',
    'vehicleId',
    'registrationSnapshot',
    'technicianId',
    'adminNote',
    'depositPence',
    'balancePence',
    'pricePenceSnapshot',
    'gatewayReference',
    'paymentToken',
    'gatewayPaymentTokenEncrypted',
  ]) {
    test(`excludes ${field} from the booking summary`, async () => {
      const row = bookingRow();

      const result = await getSettlementBooking(row.id, administrator(), { db: database(row) });

      assert.equal(Object.hasOwn(result, field), false);
    });
  }

  test('excludes private database values from serialised output', async () => {
    const row = bookingRow();

    const result = await getSettlementBooking(row.id, administrator(), { db: database(row) });

    const serialised = JSON.stringify(result);

    for (const value of [
      row.customer_id,
      row.vehicle_id,
      row.technician_id,
      row.registration_snapshot,
      row.admin_note,
      row.gateway_tx_ref,
      row.gateway_payment_token_encrypted,
    ]) {
      assert.ok(!serialised.includes(value));
    }
  });

  test('does not mutate the retrieved booking record', async () => {
    const row = Object.freeze(bookingRow());
    const original = structuredClone(row);

    await getSettlementBooking(row.id, administrator(), { db: database(row) });

    assert.deepEqual(row, original);
  });
});

describe('T-68.4 settlement query integrity', () => {
  test('verifies both booking and vehicle parameters', async () => {
    const row = bookingRow();
    const db = database(row);

    await getSettlementBooking(row.id, administrator(), { db });

    assert.equal(db.calls.length, 2);

    const [bookingQuery, vehicleQuery] = db.calls;

    assert.match(bookingQuery.sql, /\bFROM\s+booking\b/i);
    assert.match(vehicleQuery.sql, /\bFROM\s+vehicle\b/i);

    assert.deepEqual(bookingQuery.parameters, [row.id]);

    assert.deepEqual(vehicleQuery.parameters, [row.vehicle_id]);

    assert.ok(!bookingQuery.sql.includes(row.id));

    assert.ok(!vehicleQuery.sql.includes(row.vehicle_id));

    assert.match(bookingQuery.sql, /\$1/);
    assert.match(vehicleQuery.sql, /\$1/);
  });

  test('performs read-only booking and vehicle lookups', async () => {
    const row = bookingRow();
    const db = database(row);

    await getSettlementBooking(row.id, administrator(), { db });

    assert.equal(db.calls.length, 2);

    for (const query of db.calls) {
      assert.match(query.sql, /^\s*SELECT\b/i);

      assert.doesNotMatch(query.sql, /\b(INSERT|UPDATE|DELETE|TRUNCATE)\b/i);
    }
  });

  test('retrieves a garage booking without querying a vehicle', async () => {
    const row = bookingRow({
      vehicle_id: null,
      customer_id: null,
      registration_snapshot: null,
      admin_note: 'Garage counter appointment',
    });

    const db = database(row);

    const result = await getSettlementBooking(row.id, administrator(), { db });

    assert.equal(db.calls.length, 1);

    assert.match(db.calls[0].sql, /\bFROM\s+booking\b/i);

    assert.equal(result.id, row.id);

    assert.equal(result.balanceStatus, 'OUTSTANDING');

    assert.equal(Object.hasOwn(result, 'adminNote'), false);

    assert.equal(Object.hasOwn(result, 'vehicle'), false);

    assert.ok(!JSON.stringify(result).includes(row.admin_note));
  });

  test('propagates database failures', async () => {
    const failure = new Error('Synthetic database failure');

    const db = {
      async query() {
        throw failure;
      },
    };

    await assert.rejects(
      getSettlementBooking(randomUUID(), administrator(), { db }),
      (error) => error === failure,
    );
  });
});
