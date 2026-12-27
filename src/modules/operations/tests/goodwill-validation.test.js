/**
 * T-67.4 goodwill refund validation regression tests.
 *
 * US-BK-14, BR-27, W-38, F/C-2.3
 */

import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { describe, test } from 'node:test';

import {
  goodwillBookingIdSchema,
  goodwillReasonSchema,
  goodwillRefundPercentSchema,
  goodwillRefundSchema,
} from '../goodwill-validation.js';

const bookingId = randomUUID();

describe('T-67.4 booking identifier validation', () => {
  test('accepts a valid booking UUID', () => {
    assert.equal(goodwillBookingIdSchema.parse(bookingId), bookingId);
  });

  test('accepts uppercase UUID representations', () => {
    const uppercase = bookingId.toUpperCase();

    assert.equal(goodwillBookingIdSchema.parse(uppercase), uppercase);
  });

  const invalid = [
    ['missing identifier', undefined],
    ['null identifier', null],
    ['empty identifier', ''],
    ['whitespace identifier', '   '],
    ['malformed identifier', 'invalid'],
    ['numeric identifier', 123],
    ['boolean identifier', true],
    ['array identifier', [bookingId]],
    ['object identifier', { id: bookingId }],
    ['truncated UUID', bookingId.slice(0, -1)],
    ['leading whitespace', ` ${bookingId}`],
    ['trailing whitespace', `${bookingId} `],
    ['missing separators', bookingId.replaceAll('-', '')],
    ['repeated identifiers', [bookingId, bookingId]],
  ];

  for (const [label, value] of invalid) {
    test(`rejects ${label}`, () => {
      assert.equal(goodwillBookingIdSchema.safeParse(value).success, false);
    });
  }
});

describe('T-67.4 mandatory refund reason', () => {
  const valid = [
    ['ordinary reason', 'Service disruption', 'Service disruption'],
    ['single character', 'A', 'A'],
    ['surrounding spaces', '  Garage delay  ', 'Garage delay'],
    ['internal spaces', 'Service   delay', 'Service   delay'],
    ['maximum length', 'a'.repeat(500), 'a'.repeat(500)],
    ['trimmed maximum length', ` ${'a'.repeat(500)} `, 'a'.repeat(500)],
    ['punctuation', 'Delay: 30 minutes.', 'Delay: 30 minutes.'],
    ['multiline reason', 'Delay\nResolution', 'Delay\nResolution'],
  ];

  for (const [label, value, expected] of valid) {
    test(`accepts ${label}`, () => {
      assert.equal(goodwillReasonSchema.parse(value), expected);
    });
  }

  const invalid = [
    ['missing reason', undefined],
    ['null reason', null],
    ['empty reason', ''],
    ['whitespace-only reason', '   '],
    ['tab-only reason', '\t'],
    ['newline-only reason', '\n'],
    ['501 characters', 'a'.repeat(501)],
    ['excessive length', 'a'.repeat(10000)],
    ['numeric reason', 123],
    ['boolean reason', true],
    ['array reason', ['Service delay']],
    ['object reason', { reason: 'Service delay' }],
  ];

  for (const [label, value] of invalid) {
    test(`rejects ${label}`, () => {
      assert.equal(goodwillReasonSchema.safeParse(value).success, false);
    });
  }
});

describe('T-67.4 valid goodwill percentages', () => {
  const valid = [
    ['minimum percentage', 1, 1],
    ['ten percent', 10, 10],
    ['quarter refund', 25, 25],
    ['half refund', 50, 50],
    ['three-quarter refund', 75, 75],
    ['99 percent', 99, 99],
    ['full refund', 100, 100],
    ['minimum string percentage', '1', 1],
    ['partial string percentage', '50', 50],
    ['maximum string percentage', '100', 100],
    ['surrounding whitespace', ' 50 ', 50],
    ['leading zero percentage', '050', 50],
  ];

  for (const [label, value, expected] of valid) {
    test(`accepts ${label}`, () => {
      assert.equal(goodwillRefundPercentSchema.parse(value), expected);
    });
  }

  test('accepts every permitted whole percentage', () => {
    for (let value = 1; value <= 100; value++) {
      assert.equal(goodwillRefundPercentSchema.parse(value), value);

      assert.equal(goodwillRefundPercentSchema.parse(String(value)), value);
    }
  });
});

describe('T-67.4 invalid goodwill percentages', () => {
  const invalid = [
    ['zero refund', 0],
    ['zero string', '0'],
    ['padded zero', '000'],
    ['negative percentage', -1],
    ['negative string', '-1'],
    ['above maximum', 101],
    ['above maximum string', '101'],
    ['excessive percentage', 999999],
    ['decimal number', 50.5],
    ['decimal string', '50.5'],
    ['decimal zero suffix', '50.0'],
    ['scientific notation', '1e2'],
    ['hexadecimal notation', '0x32'],
    ['percentage symbol', '50%'],
    ['positive sign', '+50'],
    ['alphabetic input', 'abc'],
    ['mixed input', '50abc'],
    ['empty input', ''],
    ['whitespace input', '   '],
    ['missing percentage', undefined],
    ['null percentage', null],
    ['boolean true', true],
    ['boolean false', false],
    ['array percentage', ['50']],
    ['repeated percentages', ['50', '100']],
    ['object percentage', { value: 50 }],
    ['NaN', Number.NaN],
    ['positive infinity', Infinity],
    ['negative infinity', -Infinity],
  ];

  for (const [label, value] of invalid) {
    test(`rejects ${label}`, () => {
      assert.equal(goodwillRefundPercentSchema.safeParse(value).success, false);
    });
  }
});

describe('T-67.4 complete goodwill refund submission', () => {
  for (const percentage of [1, 25, 50, 100]) {
    test(`accepts a ${percentage} percent refund`, () => {
      const result = goodwillRefundSchema.parse({
        refundPercent: String(percentage),
        reason: '  Customer service resolution  ',
      });

      assert.deepEqual(result, {
        refundPercent: percentage,
        reason: 'Customer service resolution',
      });
    });
  }

  test('rejects a missing refund percentage', () => {
    assert.equal(
      goodwillRefundSchema.safeParse({
        reason: 'Service delay',
      }).success,
      false,
    );
  });

  test('rejects a missing reason', () => {
    assert.equal(
      goodwillRefundSchema.safeParse({
        refundPercent: '50',
      }).success,
      false,
    );
  });

  test('rejects an empty submission', () => {
    assert.equal(goodwillRefundSchema.safeParse({}).success, false);
  });

  test('rejects a null submission', () => {
    assert.equal(goodwillRefundSchema.safeParse(null).success, false);
  });

  test('reports both invalid form fields', () => {
    const result = goodwillRefundSchema.safeParse({
      refundPercent: '0',
      reason: '   ',
    });

    assert.equal(result.success, false);

    const fields = result.error.issues.map((issue) => issue.path[0]);

    assert.ok(fields.includes('reason'));
    assert.ok(fields.includes('refundPercent'));
  });
});

describe('T-67.4 unexpected field protection', () => {
  const fields = [
    ['administrator identity', 'administratorId', randomUUID()],
    ['administrator role', 'role', 'GARAGE_ADMIN'],
    ['booking identifier', 'bookingId', randomUUID()],
    ['customer identifier', 'customerId', randomUUID()],
    ['booking status', 'bookingStatus', 'COMPLETED'],
    ['refund amount', 'amountPence', 999999],
    ['deposit amount', 'depositPence', 999999],
    ['balance amount', 'balancePence', 999999],
    ['collected amount', 'collectedPence', 999999],
    ['previous refund amount', 'refundedPence', 0],
    ['remaining refundable amount', 'refundablePence', 999999],
    ['payment token', 'paymentToken', 'untrusted'],
    ['gateway reference', 'gatewayTransactionId', 'untrusted'],
    ['refund destination', 'refundDestination', 'untrusted'],
    ['idempotency key', 'idempotencyKey', 'untrusted'],
    ['payment status', 'paymentStatus', 'SUCCEEDED'],
    ['CSRF token', '_csrf', 'synthetic-token'],
  ];

  for (const [label, key, value] of fields) {
    test(`excludes unexpected ${label}`, () => {
      const result = goodwillRefundSchema.parse({
        refundPercent: '50',
        reason: 'Workshop delay',
        [key]: value,
      });

      assert.deepEqual(result, {
        refundPercent: 50,
        reason: 'Workshop delay',
      });

      assert.equal(Object.hasOwn(result, key), false);
    });
  }

  test('does not mutate the submitted form', () => {
    const input = Object.freeze({
      refundPercent: '50',
      reason: '  Workshop delay  ',
      amountPence: 999999,
    });

    goodwillRefundSchema.parse(input);

    assert.equal(input.refundPercent, '50');
    assert.equal(input.reason, '  Workshop delay  ');
    assert.equal(input.amountPence, 999999);
  });
});
