/**
 * T-67.4 / US-BK-14 / BR-27 / MS-BK-09 / W-38.
 *
 * Goodwill financial retrieval regression tests using the
 * public T-64 payments interface and synthetic query results.
 */

import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { describe, test } from 'node:test';

import { getGoodwillFinancials, projectGoodwillFinancials } from '../goodwill-financials.js';

import { ConflictError, ForbiddenError, NotFoundError } from '../../../shared/errors.js';

import { MAX_PENCE } from '../../../shared/money.js';

const bookingId = randomUUID();

const admin = {
  id: randomUUID(),
  role: 'GARAGE_ADMIN',
};

const account = {
  collectedPence: 6000,
  refundedPence: 1200,
  refundPendingPence: 600,
  refundablePence: 4200,
};

function createDatabase({
  status = 'COMPLETED',
  missing = false,
  charges = [
    {
      id: randomUUID(),
      amount_pence: 5400,
      refunded: 1200,
      unfinished: 600,
    },
    {
      id: randomUUID(),
      amount_pence: 600,
      refunded: 0,
      unfinished: 0,
    },
  ],
} = {}) {
  const calls = [];

  return {
    calls,

    async query(sql, params) {
      calls.push({ sql, params });

      if (/FROM booking WHERE/i.test(sql)) {
        return {
          rows: missing
            ? []
            : [
                {
                  status,
                  balance_status: 'SETTLED',
                  balance_pence: 5400,
                },
              ],
        };
      }

      if (/FROM payment_transaction t/i.test(sql)) {
        return {
          rows: charges,
        };
      }

      throw new Error('Unexpected financial query');
    },
  };
}

describe('T-67.4 financial account projection', () => {
  test('preserves authoritative financial amounts', () => {
    assert.deepEqual(projectGoodwillFinancials(account), account);
  });

  test('returns a separate financial summary object', () => {
    assert.notEqual(projectGoodwillFinancials(account), account);
  });

  test('preserves zero amounts for an empty account', () => {
    const empty = {
      collectedPence: 0,
      refundedPence: 0,
      refundPendingPence: 0,
      refundablePence: 0,
    };

    assert.deepEqual(projectGoodwillFinancials(empty), empty);
  });

  test('preserves a fully refunded financial account', () => {
    const refunded = {
      collectedPence: 6000,
      refundedPence: 6000,
      refundPendingPence: 0,
      refundablePence: 0,
    };

    assert.deepEqual(projectGoodwillFinancials(refunded), refunded);
  });

  test('preserves a fully pending refund account', () => {
    const pending = {
      collectedPence: 6000,
      refundedPence: 0,
      refundPendingPence: 6000,
      refundablePence: 0,
    };

    assert.deepEqual(projectGoodwillFinancials(pending), pending);
  });

  test('preserves a single refundable penny', () => {
    const penny = {
      collectedPence: 6000,
      refundedPence: 5999,
      refundPendingPence: 0,
      refundablePence: 1,
    };

    assert.deepEqual(projectGoodwillFinancials(penny), penny);
  });

  test('accepts the maximum supported integer-pence amount', () => {
    const maximum = {
      collectedPence: MAX_PENCE,
      refundedPence: 0,
      refundPendingPence: 0,
      refundablePence: MAX_PENCE,
    };

    assert.deepEqual(projectGoodwillFinancials(maximum), maximum);
  });

  test('does not mutate the original payment account', () => {
    const original = Object.freeze({ ...account });

    projectGoodwillFinancials(original);

    assert.deepEqual(original, account);
  });

  test('rejects missing payment information', () => {
    assert.equal(projectGoodwillFinancials(undefined), null);
  });

  test('rejects a null payment account', () => {
    assert.equal(projectGoodwillFinancials(null), null);
  });

  test('rejects an empty payment account', () => {
    assert.equal(projectGoodwillFinancials({}), null);
  });

  test('rejects refunded amounts exceeding collections', () => {
    assert.equal(
      projectGoodwillFinancials({
        ...account,
        refundedPence: 6001,
      }),
      null,
    );
  });

  test('rejects excessive remaining refundable amounts', () => {
    assert.equal(
      projectGoodwillFinancials({
        ...account,
        refundablePence: 4201,
      }),
      null,
    );
  });

  test('rejects inconsistent pending financial obligations', () => {
    assert.equal(
      projectGoodwillFinancials({
        ...account,
        refundPendingPence: 601,
      }),
      null,
    );
  });
});

describe('T-67.4 integer-pence financial safeguards', () => {
  const fields = ['collectedPence', 'refundedPence', 'refundPendingPence', 'refundablePence'];

  const invalidValues = [
    ['negative amount', -1],
    ['fractional amount', 0.5],
    ['numeric string', '600'],
    ['null', null],
    ['undefined', undefined],
    ['boolean', true],
    ['array', [600]],
    ['object', { amount: 600 }],
    ['NaN', Number.NaN],
    ['positive infinity', Number.POSITIVE_INFINITY],
    ['negative infinity', Number.NEGATIVE_INFINITY],
    ['database integer overflow', MAX_PENCE + 1],
  ];

  for (const field of fields) {
    for (const [description, value] of invalidValues) {
      test(`rejects ${field} containing ${description}`, () => {
        const result = projectGoodwillFinancials({
          ...account,
          [field]: value,
        });

        assert.equal(result, null);
      });
    }
  }
});

describe('T-67.4 restricted payment disclosure', () => {
  const privateFields = [
    'gatewayReference',
    'gatewayTransactionId',
    'gatewayPaymentTokenEncrypted',
    'paymentToken',
    'customerId',
    'customerEmail',
    'cardNumber',
    'administratorId',
    'externalReference',
    'idempotencyKey',
    'refundDestination',
    'billingAddress',
    'invoiceNumber',
    'transactionId',
  ];

  for (const field of privateFields) {
    test(`excludes private ${field}`, () => {
      const result = projectGoodwillFinancials({
        ...account,
        [field]: 'PRIVATE-FINANCIAL-VALUE',
      });

      assert.deepEqual(result, account);

      assert.equal(Object.hasOwn(result, field), false);

      assert.doesNotMatch(JSON.stringify(result), /PRIVATE-FINANCIAL-VALUE/);
    });
  }
});

describe('T-67.4 financial access enforcement', () => {
  for (const role of [
    'CUSTOMER',
    'TECHNICIAN',
    'TECH_ADMIN',
    'SUPER_ADMIN',
    'UNKNOWN',
    'garage_admin',
  ]) {
    test(`rejects ${role} before financial access`, async () => {
      const db = createDatabase();

      await assert.rejects(
        getGoodwillFinancials(bookingId, { id: randomUUID(), role }, { db }),
        ForbiddenError,
      );

      assert.equal(db.calls.length, 0);
    });
  }

  test('rejects unauthenticated requests', async () => {
    const db = createDatabase();

    await assert.rejects(getGoodwillFinancials(bookingId, null, { db }), ForbiddenError);

    assert.equal(db.calls.length, 0);
  });

  test('rejects malformed administrator identities', async () => {
    const db = createDatabase();

    await assert.rejects(
      getGoodwillFinancials(bookingId, { id: 'invalid', role: 'GARAGE_ADMIN' }, { db }),
      ForbiddenError,
    );

    assert.equal(db.calls.length, 0);
  });

  test('rejects malformed booking identifiers before payment access', async () => {
    const db = createDatabase();

    await assert.rejects(getGoodwillFinancials('invalid', admin, { db }), NotFoundError);

    assert.equal(db.calls.length, 0);
  });

  test('authorisation precedes booking validation', async () => {
    const db = createDatabase();

    await assert.rejects(
      getGoodwillFinancials('invalid', { id: randomUUID(), role: 'TECHNICIAN' }, { db }),
      ForbiddenError,
    );

    assert.equal(db.calls.length, 0);
  });

  test('rejects unknown bookings without retrieving charges', async () => {
    const db = createDatabase({ missing: true });

    await assert.rejects(getGoodwillFinancials(bookingId, admin, { db }), NotFoundError);

    assert.equal(db.calls.length, 1);
  });
});

describe('T-67.4 BR-27 financial eligibility', () => {
  for (const status of ['COMPLETED', 'NO_SHOW', 'UNRESOLVED']) {
    test(`retrieves authoritative amounts for ${status}`, async () => {
      const db = createDatabase({ status });

      const result = await getGoodwillFinancials(bookingId, admin, { db });

      assert.deepEqual(result, account);
    });
  }

  for (const status of [
    'CONFIRMED',
    'REASSIGNMENT_REQUIRED',
    'PENDING_PAYMENT',
    'CUSTOMER_CANCELLED',
    'CANCELLED_ADMIN',
    'EXPIRED',
  ]) {
    test(`rejects financial access for ${status}`, async () => {
      const db = createDatabase({ status });

      await assert.rejects(getGoodwillFinancials(bookingId, admin, { db }), ConflictError);

      assert.equal(db.calls.length, 1);
    });
  }
});

describe('T-67.4 public payment account integration', () => {
  test('combines eligible gateway charges through T-64', async () => {
    const db = createDatabase();

    const result = await getGoodwillFinancials(bookingId, admin, { db });

    assert.equal(result.collectedPence, 6000);
    assert.equal(result.refundedPence, 1200);
    assert.equal(result.refundPendingPence, 600);
    assert.equal(result.refundablePence, 4200);
  });

  test('preserves an account without eligible gateway charges', async () => {
    const db = createDatabase({ charges: [] });

    const result = await getGoodwillFinancials(bookingId, admin, { db });

    assert.deepEqual(result, {
      collectedPence: 0,
      refundedPence: 0,
      refundPendingPence: 0,
      refundablePence: 0,
    });
  });

  test('respects pending refunds against the original charge', async () => {
    const db = createDatabase({
      charges: [
        {
          id: randomUUID(),
          amount_pence: 600,
          refunded: 100,
          unfinished: 200,
        },
      ],
    });

    const result = await getGoodwillFinancials(bookingId, admin, { db });

    assert.equal(result.refundablePence, 300);
    assert.equal(result.refundPendingPence, 200);
  });

  test('ignores financial overrides supplied on the actor', async () => {
    const db = createDatabase();

    const result = await getGoodwillFinancials(
      bookingId,
      {
        ...admin,
        collectedPence: 999999,
        refundablePence: 999999,
        refundedPence: 0,
        refundPendingPence: 0,
      },
      { db },
    );

    assert.deepEqual(result, account);
  });

  test('uses parameterised booking and transaction queries', async () => {
    const db = createDatabase();

    await getGoodwillFinancials(bookingId, admin, { db });

    assert.equal(db.calls.length, 2);

    for (const call of db.calls) {
      assert.deepEqual(call.params, [bookingId]);
      assert.match(call.sql, /\$1/);
      assert.equal(call.sql.includes(bookingId), false);
    }
  });

  test('performs read-only account retrieval', async () => {
    const db = createDatabase();

    await getGoodwillFinancials(bookingId, admin, { db });

    assert.equal(db.calls.length, 2);

    for (const call of db.calls) {
      assert.match(call.sql.trim(), /^SELECT/i);

      assert.doesNotMatch(call.sql, /\b(INSERT|UPDATE|DELETE|TRUNCATE)\b/i);
    }
  });

  test('propagates payment repository failures', async () => {
    const failure = new Error('Synthetic financial failure');

    const db = {
      async query() {
        throw failure;
      },
    };

    await assert.rejects(
      getGoodwillFinancials(bookingId, admin, { db }),
      (error) => error === failure,
    );
  });
});
