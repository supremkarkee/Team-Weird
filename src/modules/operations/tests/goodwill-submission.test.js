/**
 * T-67.4 / US-BK-14 / BR-27 / F/C-2.3 / W-38.
 * Expected refundable balance submission regression tests.
 */

import assert from 'node:assert/strict';
import { describe, test } from 'node:test';

import {
  expectedRefundablePenceSchema,
  goodwillSubmissionSchema,
  goodwillRefundSchema,
} from '../goodwill-validation.js';

import { MAX_PENCE } from '../../../shared/money.js';

const validForm = {
  refundPercent: '50',
  reason: 'Customer service adjustment',
  expectedRefundablePence: '5400',
};

const expected = {
  refundPercent: 50,
  reason: 'Customer service adjustment',
  expectedRefundablePence: 5400,
};

describe('T-67.4 expected refundable balance conversion', () => {
  const amounts = [0, 1, 99, 100, 600, 5400, 6000, 99999, MAX_PENCE - 1, MAX_PENCE];

  for (const amount of amounts) {
    test(`converts hidden form amount ${amount} to integer pence`, () => {
      const result = expectedRefundablePenceSchema.parse(String(amount));

      assert.equal(result, amount);
      assert.equal(typeof result, 'number');
      assert.ok(Number.isSafeInteger(result));
    });

    test(`preserves numeric amount ${amount}`, () => {
      const result = expectedRefundablePenceSchema.parse(amount);

      assert.equal(result, amount);
    });
  }
});

describe('T-67.4 malformed refundable balance protection', () => {
  const invalid = [
    ['missing value', undefined],
    ['null value', null],
    ['empty string', ''],
    ['whitespace', '   '],
    ['surrounding whitespace', ' 600 '],
    ['negative string', '-600'],
    ['explicit positive sign', '+600'],
    ['decimal number string', '6.50'],
    ['fractional penny', '0.01'],
    ['decimal whole amount', '600.00'],
    ['scientific notation', '6e2'],
    ['uppercase scientific notation', '6E2'],
    ['hexadecimal notation', '0x10'],
    ['binary notation', '0b101'],
    ['leading zero', '0600'],
    ['repeated zero', '00'],
    ['currency symbol', '\u00a36.00'],
    ['comma separator', '6,000'],
    ['alphabetic suffix', '600abc'],
    ['alphabetic prefix', 'abc600'],
    ['embedded whitespace', '6 00'],
    ['embedded newline', '6\n00'],
    ['embedded null byte', '6\0' + '00'],
    ['negative integer', -1],
    ['fractional number', 1.5],
    ['NaN', Number.NaN],
    ['positive infinity', Number.POSITIVE_INFINITY],
    ['negative infinity', Number.NEGATIVE_INFINITY],
    ['integer overflow', MAX_PENCE + 1],
    ['string overflow', String(MAX_PENCE + 1)],
    ['unsafe integer', Number.MAX_SAFE_INTEGER + 1],
    ['oversized input', '9'.repeat(1000)],
    ['boolean true', true],
    ['boolean false', false],
    ['empty array', []],
    ['repeated form field', ['600', '5400']],
    ['single-element array', ['600']],
    ['empty object', {}],
    ['nested amount', { amount: 600 }],
  ];

  for (const [description, value] of invalid) {
    test(`rejects ${description}`, () => {
      const result = expectedRefundablePenceSchema.safeParse(value);

      assert.equal(result.success, false);
    });
  }
});

describe('T-67.4 complete refund submission', () => {
  test('prepares the required T-64 payment arguments', () => {
    assert.deepEqual(goodwillSubmissionSchema.parse(validForm), expected);
  });

  test('requires the expected refundable amount', () => {
    const result = goodwillSubmissionSchema.safeParse({
      refundPercent: '50',
      reason: 'Customer service adjustment',
    });

    assert.equal(result.success, false);

    assert.ok(result.error.issues.some((issue) => issue.path[0] === 'expectedRefundablePence'));
  });

  test('accepts the zero comparison value required by T-64', () => {
    const result = goodwillSubmissionSchema.parse({
      ...validForm,
      expectedRefundablePence: '0',
    });

    assert.equal(result.expectedRefundablePence, 0);
  });

  test('normalises administrator reason whitespace', () => {
    const result = goodwillSubmissionSchema.parse({
      ...validForm,
      reason: '  Customer service adjustment  ',
    });

    assert.deepEqual(result, expected);
  });

  test('preserves the minimum refund percentage', () => {
    const result = goodwillSubmissionSchema.parse({
      ...validForm,
      refundPercent: '1',
    });

    assert.equal(result.refundPercent, 1);
  });

  test('preserves the maximum refund percentage', () => {
    const result = goodwillSubmissionSchema.parse({
      ...validForm,
      refundPercent: '100',
    });

    assert.equal(result.refundPercent, 100);
  });

  test('rejects an invalid percentage despite a valid balance', () => {
    const result = goodwillSubmissionSchema.safeParse({
      ...validForm,
      refundPercent: '101',
    });

    assert.equal(result.success, false);
  });

  test('rejects a missing reason despite a valid balance', () => {
    const result = goodwillSubmissionSchema.safeParse({
      ...validForm,
      reason: '   ',
    });

    assert.equal(result.success, false);
  });

  test('rejects an excessive administrator reason', () => {
    const result = goodwillSubmissionSchema.safeParse({
      ...validForm,
      reason: 'A'.repeat(501),
    });

    assert.equal(result.success, false);
  });

  test('accepts a 500-character administrator reason', () => {
    const result = goodwillSubmissionSchema.parse({
      ...validForm,
      reason: 'A'.repeat(500),
    });

    assert.equal(result.reason.length, 500);
  });

  test('does not mutate the supplied form', () => {
    const original = Object.freeze({ ...validForm });

    goodwillSubmissionSchema.parse(original);

    assert.deepEqual(original, validForm);
  });

  test('preserves existing standalone refund validation', () => {
    const result = goodwillRefundSchema.parse(validForm);

    assert.deepEqual(result, {
      refundPercent: 50,
      reason: 'Customer service adjustment',
    });
  });
});

describe('T-67.4 untrusted financial and identity field exclusion', () => {
  const fields = [
    'refundAmountPence',
    'amountPence',
    'collectedPence',
    'refundedPence',
    'refundablePence',
    'refundPendingPence',
    'depositPence',
    'balancePence',
    'customerId',
    'administratorId',
    'actorId',
    'role',
    'processedBy',
    'bookingId',
    'bookingStatus',
    'paymentToken',
    'gatewayReference',
    'transactionId',
    'invoiceNumber',
    'creditNoteNumber',
    'refundDestination',
    'idempotencyKey',
    'requestId',
    'auditActor',
    '_csrf',
  ];

  for (const field of fields) {
    test(`excludes submitted ${field}`, () => {
      const result = goodwillSubmissionSchema.parse({
        ...validForm,
        [field]: 'UNTRUSTED-VALUE',
      });

      assert.deepEqual(result, expected);
      assert.equal(Object.hasOwn(result, field), false);
    });
  }

  test('excludes combined financial and administrator overrides', () => {
    const overrides = Object.fromEntries(fields.map((field) => [field, 'UNTRUSTED-VALUE']));

    const result = goodwillSubmissionSchema.parse({
      ...validForm,
      ...overrides,
    });

    assert.deepEqual(result, expected);
  });

  test('submitted refundable amount cannot replace the expected snapshot', () => {
    const result = goodwillSubmissionSchema.safeParse({
      refundPercent: '50',
      reason: 'Customer service adjustment',
      refundablePence: '5400',
      collectedPence: '6000',
    });

    assert.equal(result.success, false);
  });

  test('retains only the three permitted submission fields', () => {
    const result = goodwillSubmissionSchema.parse(validForm);

    assert.deepEqual(Object.keys(result).sort(), [
      'expectedRefundablePence',
      'reason',
      'refundPercent',
    ]);
  });
});
