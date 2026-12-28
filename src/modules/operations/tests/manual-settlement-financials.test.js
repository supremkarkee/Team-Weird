import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { describe, test } from 'node:test';

import { ConflictError, ForbiddenError, NotFoundError } from '../../../shared/errors.js';

import {
  getSettlementFinancials,
  isValidSettlementAmount,
  selectOutstandingBalance,
} from '../manual-settlement-financials.js';

function administrator() {
  return {
    id: randomUUID(),
    role: 'GARAGE_ADMIN',
  };
}

function paymentRow(overrides = {}) {
  return {
    booking_id: randomUUID(),
    start_at: new Date('2026-12-28T11:00:00Z'),
    registration_snapshot: 'TEST123',
    balance_pence: 5400,
    failed_at: new Date('2026-12-28T12:00:00Z'),
    last_error_code: 'SYNTHETIC_FAILURE',
    ...overrides,
  };
}

function database(rows = []) {
  const calls = [];

  return {
    calls,

    async query(sql, parameters) {
      calls.push({ sql, parameters });

      return {
        rows,
        rowCount: rows.length,
      };
    },
  };
}

describe('T-68.4 settlement amount validation', () => {
  for (const amount of [1, 10, 99, 100, 101, 5400, 100000, 2147483647]) {
    test(`accepts ${amount} whole pence`, () => {
      assert.equal(isValidSettlementAmount(amount), true);
    });
  }

  for (const [description, amount] of [
    ['zero', 0],
    ['negative amount', -1],
    ['negative balance', -5400],
    ['fractional penny', 0.5],
    ['fractional balance', 5400.25],
    ['numeric string', '5400'],
    ['currency string', '54.00'],
    ['empty string', ''],
    ['null', null],
    ['undefined', undefined],
    ['true', true],
    ['false', false],
    ['empty array', []],
    ['numeric array', [5400]],
    ['object', { amount: 5400 }],
    ['NaN', Number.NaN],
    ['positive infinity', Infinity],
    ['negative infinity', -Infinity],
    ['database integer overflow', 2147483648],
    ['unsafe integer', Number.MAX_SAFE_INTEGER + 1],
  ]) {
    test(`rejects ${description}`, () => {
      assert.equal(isValidSettlementAmount(amount), false);
    });
  }
});

describe('T-68.4 outstanding balance selection', () => {
  test('selects the requested booking', () => {
    const id = randomUUID();

    const result = selectOutstandingBalance(id, [{ bookingId: id, balancePence: 5400 }]);

    assert.deepEqual(result, {
      bookingId: id,
      balancePence: 5400,
    });
  });

  test('selects the correct balance among unrelated bookings', () => {
    const id = randomUUID();

    const result = selectOutstandingBalance(id, [
      { bookingId: randomUUID(), balancePence: 1000 },
      { bookingId: id, balancePence: 5400 },
      { bookingId: randomUUID(), balancePence: 9000 },
    ]);

    assert.equal(result.balancePence, 5400);
    assert.equal(result.bookingId, id);
  });

  test('matches equivalent UUID letter casing', () => {
    const id = randomUUID();

    const result = selectOutstandingBalance(id.toUpperCase(), [
      { bookingId: id, balancePence: 5400 },
    ]);

    assert.equal(result.bookingId, id);
  });

  test('rejects an empty outstanding queue', () => {
    assert.throws(() => selectOutstandingBalance(randomUUID(), []), ConflictError);
  });

  test('rejects a queue containing only unrelated bookings', () => {
    assert.throws(
      () =>
        selectOutstandingBalance(randomUUID(), [{ bookingId: randomUUID(), balancePence: 5400 }]),
      ConflictError,
    );
  });

  test('rejects duplicate matching balance records', () => {
    const id = randomUUID();

    assert.throws(
      () =>
        selectOutstandingBalance(id, [
          { bookingId: id, balancePence: 5400 },
          { bookingId: id, balancePence: 5400 },
        ]),
      ConflictError,
    );
  });

  test('rejects conflicting outstanding amounts', () => {
    const id = randomUUID();

    assert.throws(
      () =>
        selectOutstandingBalance(id, [
          { bookingId: id, balancePence: 5400 },
          { bookingId: id, balancePence: 9000 },
        ]),
      ConflictError,
    );
  });

  test('rejects a matching record without an amount', () => {
    const id = randomUUID();

    assert.throws(() => selectOutstandingBalance(id, [{ bookingId: id }]), ConflictError);
  });

  test('excludes unrelated payment metadata', () => {
    const id = randomUUID();

    const result = selectOutstandingBalance(id, [
      {
        bookingId: id,
        balancePence: 5400,
        registrationSnapshot: 'PRIVATE-REG',
        lastErrorCode: 'PRIVATE-ERROR',
        paymentToken: 'PRIVATE-TOKEN',
        gatewayReference: 'PRIVATE-REFERENCE',
        failedAt: '2026-12-28T12:00:00Z',
      },
    ]);

    assert.deepEqual(result, {
      bookingId: id,
      balancePence: 5400,
    });
  });

  test('does not mutate the authoritative balance queue', () => {
    const id = randomUUID();

    const balances = Object.freeze([
      Object.freeze({
        bookingId: id,
        balancePence: 5400,
      }),
    ]);

    selectOutstandingBalance(id, balances);

    assert.equal(balances[0].balancePence, 5400);
    assert.equal(balances[0].bookingId, id);
  });

  for (const [description, collection] of [
    ['null queue', null],
    ['undefined queue', undefined],
    ['object queue', {}],
    ['string queue', 'invalid'],
    ['boolean queue', true],
  ]) {
    test(`rejects ${description}`, () => {
      assert.throws(() => selectOutstandingBalance(randomUUID(), collection), ConflictError);
    });
  }
});

describe('T-68.4 financial access enforcement', () => {
  for (const role of [
    'CUSTOMER',
    'TECHNICIAN',
    'TECH_ADMIN',
    'SUPER_ADMIN',
    'UNKNOWN',
    'garage_admin',
  ]) {
    test(`rejects ${role} before payment retrieval`, async () => {
      const db = database();

      await assert.rejects(
        getSettlementFinancials(randomUUID(), { id: randomUUID(), role }, { db }),
        ForbiddenError,
      );

      assert.equal(db.calls.length, 0);
    });
  }

  test('rejects an unauthenticated request', async () => {
    const db = database();

    await assert.rejects(getSettlementFinancials(randomUUID(), null, { db }), ForbiddenError);

    assert.equal(db.calls.length, 0);
  });

  test('rejects a malformed booking ID before payment access', async () => {
    const db = database();

    await assert.rejects(
      getSettlementFinancials('invalid', administrator(), { db }),
      NotFoundError,
    );

    assert.equal(db.calls.length, 0);
  });

  test('authorisation takes precedence over malformed identifiers', async () => {
    const db = database();

    await assert.rejects(getSettlementFinancials('invalid', null, { db }), ForbiddenError);

    assert.equal(db.calls.length, 0);
  });
});

describe('T-68.4 public payment interface integration', () => {
  test('retrieves an outstanding balance through payments', async () => {
    const row = paymentRow();
    const db = database([row]);

    const result = await getSettlementFinancials(row.booking_id, administrator(), { db });

    assert.deepEqual(result, {
      bookingId: row.booking_id,
      balancePence: 5400,
    });

    assert.equal(db.calls.length, 1);
  });

  test('selects the correct booking from the payment queue', async () => {
    const row = paymentRow();

    const db = database([
      paymentRow({ balance_pence: 1000 }),
      row,
      paymentRow({ balance_pence: 3000 }),
    ]);

    const result = await getSettlementFinancials(row.booking_id, administrator(), { db });

    assert.equal(result.bookingId, row.booking_id);
    assert.equal(result.balancePence, 5400);
  });

  test('rejects a booking removed from the outstanding queue', async () => {
    const db = database([]);

    await assert.rejects(
      getSettlementFinancials(randomUUID(), administrator(), { db }),
      ConflictError,
    );
  });

  test('ignores financial overrides on the supplied actor', async () => {
    const row = paymentRow();
    const db = database([row]);

    const result = await getSettlementFinancials(
      row.booking_id,
      {
        ...administrator(),
        balancePence: 1,
        amountPence: 999999,
        eligible: true,
      },
      { db },
    );

    assert.equal(result.balancePence, 5400);
  });

  test('performs a read-only financial query', async () => {
    const row = paymentRow();
    const db = database([row]);

    await getSettlementFinancials(row.booking_id, administrator(), { db });

    assert.equal(db.calls.length, 1);

    assert.match(db.calls[0].sql, /^\s*SELECT\b/i);

    assert.doesNotMatch(db.calls[0].sql, /\b(INSERT|UPDATE|DELETE|TRUNCATE)\b/i);
  });

  test('propagates payment repository failures', async () => {
    const failure = new Error('Synthetic payment lookup failure');

    const db = {
      async query() {
        throw failure;
      },
    };

    await assert.rejects(
      getSettlementFinancials(randomUUID(), administrator(), { db }),
      (error) => error === failure,
    );
  });
});
