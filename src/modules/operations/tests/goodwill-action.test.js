/**
 * T-67.4 / US-BK-14 / BR-27 / MS-BK-09 / F/C-2.3.
 *
 * Security regression tests for administrator goodwill
 * refund execution through the operations action.
 */

import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { describe, test } from 'node:test';

import { recordGoodwillRefund } from '../goodwill-action.js';

import { ForbiddenError, NotFoundError, ValidationError } from '../../../shared/errors.js';

import { MAX_PENCE } from '../../../shared/money.js';

const bookingId = randomUUID();

const admin = Object.freeze({
  id: randomUUID(),
  role: 'GARAGE_ADMIN',
});

const validForm = Object.freeze({
  refundPercent: '50',
  reason: 'Customer service adjustment',
  expectedRefundablePence: '5400',
});

describe('T-67.4 goodwill action administrator enforcement', () => {
  const roles = [
    'CUSTOMER',
    'TECHNICIAN',
    'TECH_ADMIN',
    'SUPER_ADMIN',
    'UNKNOWN',
    'garage_admin',
    'Garage_Admin',
    '',
    null,
    undefined,
  ];

  for (const role of roles) {
    test(`rejects role ${String(role)}`, async () => {
      await assert.rejects(
        recordGoodwillRefund(bookingId, validForm, { id: randomUUID(), role }),
        ForbiddenError,
      );
    });
  }

  test('rejects a missing authenticated session', async () => {
    await assert.rejects(recordGoodwillRefund(bookingId, validForm, undefined), ForbiddenError);
  });

  test('rejects a null authenticated session', async () => {
    await assert.rejects(recordGoodwillRefund(bookingId, validForm, null), ForbiddenError);
  });

  test('rejects an empty authenticated actor', async () => {
    await assert.rejects(recordGoodwillRefund(bookingId, validForm, {}), ForbiddenError);
  });

  test('rejects forged administrator identity through submitted fields', async () => {
    await assert.rejects(
      recordGoodwillRefund(
        bookingId,
        {
          ...validForm,
          role: 'GARAGE_ADMIN',
          actorId: admin.id,
          administratorId: admin.id,
          isAdmin: true,
        },
        { id: randomUUID(), role: 'TECHNICIAN' },
      ),
      ForbiddenError,
    );
  });
});

describe('T-67.4 trusted administrator identity', () => {
  const identities = [
    ['missing identifier', undefined],
    ['null identifier', null],
    ['empty identifier', ''],
    ['whitespace identifier', '   '],
    ['malformed identifier', 'invalid'],
    ['numeric identifier', 123],
    ['boolean identifier', true],
    ['array identifier', [admin.id]],
    ['object identifier', { id: admin.id }],
  ];

  for (const [description, id] of identities) {
    test(`rejects ${description}`, async () => {
      await assert.rejects(
        recordGoodwillRefund(bookingId, validForm, { id, role: 'GARAGE_ADMIN' }),
        ForbiddenError,
      );
    });
  }
});

describe('T-67.4 goodwill action booking identifiers', () => {
  const identifiers = [
    ['missing identifier', undefined],
    ['null identifier', null],
    ['empty identifier', ''],
    ['whitespace identifier', '   '],
    ['malformed UUID', 'not-a-booking'],
    ['numeric identifier', 123],
    ['boolean identifier', false],
    ['array identifier', [bookingId]],
    ['nested identifier', { bookingId }],
    ['truncated UUID', bookingId.slice(0, -1)],
    ['extended UUID', `${bookingId}0`],
  ];

  for (const [description, id] of identifiers) {
    test(`rejects ${description}`, async () => {
      await assert.rejects(recordGoodwillRefund(id, validForm, admin), NotFoundError);
    });
  }

  test('submitted booking ID cannot replace an invalid route identifier', async () => {
    await assert.rejects(
      recordGoodwillRefund('invalid', { ...validForm, bookingId }, admin),
      NotFoundError,
    );
  });
});

describe('T-67.4 goodwill action authorisation precedence', () => {
  test('authorisation precedes booking identifier validation', async () => {
    await assert.rejects(
      recordGoodwillRefund('invalid', validForm, { id: randomUUID(), role: 'TECHNICIAN' }),
      ForbiddenError,
    );
  });

  test('authorisation precedes financial validation', async () => {
    await assert.rejects(
      recordGoodwillRefund(bookingId, {}, { id: randomUUID(), role: 'CUSTOMER' }),
      ForbiddenError,
    );
  });

  test('authorisation precedes missing form validation', async () => {
    await assert.rejects(recordGoodwillRefund(bookingId, null, null), ForbiddenError);
  });

  test('booking validation precedes refund field validation', async () => {
    await assert.rejects(recordGoodwillRefund('invalid', {}, admin), NotFoundError);
  });
});

describe('T-67.4 refund execution percentage enforcement', () => {
  const percentages = [
    ['zero', '0'],
    ['negative percentage', '-1'],
    ['excessive percentage', '101'],
    ['fractional percentage', '1.5'],
    ['scientific notation', '1e2'],
    ['empty percentage', ''],
    ['missing percentage', undefined],
    ['null percentage', null],
    ['boolean percentage', true],
    ['repeated percentage', ['50', '100']],
    ['nested percentage', { value: 50 }],
  ];

  for (const [description, refundPercent] of percentages) {
    test(`rejects ${description}`, async () => {
      await assert.rejects(
        recordGoodwillRefund(bookingId, { ...validForm, refundPercent }, admin),
        ValidationError,
      );
    });
  }
});

describe('T-67.4 mandatory goodwill reason enforcement', () => {
  const reasons = [
    ['missing reason', undefined],
    ['null reason', null],
    ['empty reason', ''],
    ['whitespace reason', '   '],
    ['newline-only reason', '\n'],
    ['numeric reason', 123],
    ['boolean reason', true],
    ['repeated reason', ['First', 'Second']],
    ['nested reason', { text: 'Adjustment' }],
    ['501-character reason', 'A'.repeat(501)],
  ];

  for (const [description, reason] of reasons) {
    test(`rejects ${description}`, async () => {
      await assert.rejects(
        recordGoodwillRefund(bookingId, { ...validForm, reason }, admin),
        ValidationError,
      );
    });
  }
});

describe('T-67.4 execution financial snapshot protection', () => {
  const snapshots = [
    ['missing balance', undefined],
    ['null balance', null],
    ['empty balance', ''],
    ['whitespace balance', '   '],
    ['negative balance', '-1'],
    ['fractional balance', '1.5'],
    ['scientific notation', '5e3'],
    ['boolean balance', true],
    ['repeated balance', ['600', '5400']],
    ['nested balance', { amount: 5400 }],
    ['unsafe integer', Number.MAX_SAFE_INTEGER + 1],
    ['database overflow', MAX_PENCE + 1],
    ['NaN balance', Number.NaN],
    ['infinite balance', Number.POSITIVE_INFINITY],
  ];

  for (const [description, expectedRefundablePence] of snapshots) {
    test(`rejects ${description}`, async () => {
      await assert.rejects(
        recordGoodwillRefund(bookingId, { ...validForm, expectedRefundablePence }, admin),
        ValidationError,
      );
    });
  }

  test('financial overrides cannot replace a missing snapshot', async () => {
    await assert.rejects(
      recordGoodwillRefund(
        bookingId,
        {
          refundPercent: '50',
          reason: 'Customer service adjustment',
          refundablePence: 5400,
          collectedPence: 6000,
          amountPence: 2700,
          refundAmountPence: 2700,
          gatewayReference: 'FORGED',
          paymentToken: 'FORGED',
        },
        admin,
      ),
      ValidationError,
    );
  });

  test('rejects a missing form body', async () => {
    await assert.rejects(recordGoodwillRefund(bookingId, undefined, admin), ValidationError);
  });

  test('rejects a null form body', async () => {
    await assert.rejects(recordGoodwillRefund(bookingId, null, admin), ValidationError);
  });

  test('does not mutate rejected form data', async () => {
    const form = Object.freeze({
      ...validForm,
      expectedRefundablePence: '-1',
    });

    await assert.rejects(recordGoodwillRefund(bookingId, form, admin), ValidationError);

    assert.equal(form.expectedRefundablePence, '-1');
    assert.equal(form.refundPercent, '50');
  });

  test('does not mutate rejected administrator identity', async () => {
    const actor = Object.freeze({
      id: randomUUID(),
      role: 'TECHNICIAN',
    });

    const original = { ...actor };

    await assert.rejects(recordGoodwillRefund(bookingId, validForm, actor), ForbiddenError);

    assert.deepEqual(actor, original);
  });
});
