// T-59.3 / US-BK-13 / W-33 / #97
// Administrator cancellation validation regression tests.

import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { describe, test } from 'node:test';

import {
  cancellationBookingIdSchema,
  cancellationReasonSchema,
  refundPercentSchema,
  adminCancellationSchema,
} from '../cancellation-validation.js';

describe('T-59.3 booking identifier validation', () => {
  test('accepts a valid booking UUID', () => {
    const id = randomUUID();
    assert.equal(cancellationBookingIdSchema.parse(id), id);
  });

  test('accepts uppercase UUID representations', () => {
    const id = randomUUID().toUpperCase();
    assert.equal(cancellationBookingIdSchema.parse(id), id);
  });

  const invalidIdentifiers = [
    ['empty identifier', ''],
    ['whitespace identifier', '   '],
    ['malformed identifier', 'invalid-booking'],
    ['numeric identifier', 123],
    ['null identifier', null],
    ['missing identifier', undefined],
    ['boolean identifier', true],
    ['array identifier', [randomUUID()]],
    ['object identifier', { id: randomUUID() }],
    ['truncated UUID', randomUUID().slice(0, 20)],
    ['UUID with surrounding spaces', ` ${randomUUID()} `],
  ];

  for (const [label, value] of invalidIdentifiers) {
    test(`rejects ${label}`, () => {
      assert.equal(cancellationBookingIdSchema.safeParse(value).success, false);
    });
  }
});

describe('T-59.3 administrator cancellation reason', () => {
  test('accepts a valid administrator reason', () => {
    const reason = 'Garage closure due to maintenance';
    assert.equal(cancellationReasonSchema.parse(reason), reason);
  });

  test('trims surrounding whitespace', () => {
    assert.equal(
      cancellationReasonSchema.parse('  Technician unavailable  '),
      'Technician unavailable',
    );
  });

  test('accepts a single-character reason', () => {
    assert.equal(cancellationReasonSchema.parse('A'), 'A');
  });

  test('accepts exactly 500 characters', () => {
    const reason = 'A'.repeat(500);
    assert.equal(cancellationReasonSchema.parse(reason), reason);
  });

  test('applies the character limit after trimming', () => {
    const reason = 'A'.repeat(500);
    assert.equal(cancellationReasonSchema.parse(`  ${reason}  `), reason);
  });

  test('preserves internal whitespace', () => {
    const reason = 'Garage  maintenance';
    assert.equal(cancellationReasonSchema.parse(reason), reason);
  });

  test('accepts punctuation and ordinary Unicode text', () => {
    const reason = 'Customer’s request – vehicle unavailable.';
    assert.equal(cancellationReasonSchema.parse(reason), reason);
  });

  const invalidReasons = [
    ['empty reason', ''],
    ['whitespace-only reason', '     '],
    ['newline-only reason', '\n\n'],
    ['tab-only reason', '\t\t'],
    ['501-character reason', 'A'.repeat(501)],
    ['excessively long reason', 'A'.repeat(5000)],
    ['numeric reason', 123],
    ['boolean reason', false],
    ['null reason', null],
    ['missing reason', undefined],
    ['array reason', ['Garage closed']],
    ['object reason', { reason: 'Garage closed' }],
  ];

  for (const [label, value] of invalidReasons) {
    test(`rejects ${label}`, () => {
      assert.equal(cancellationReasonSchema.safeParse(value).success, false);
    });
  }
});

describe('T-59.3 valid deposit refund percentages', () => {
  const validPercentages = [
    ['zero refund', 0, 0],
    ['minimum positive refund', 1, 1],
    ['quarter refund', 25, 25],
    ['half refund', 50, 50],
    ['three-quarter refund', 75, 75],
    ['99 percent refund', 99, 99],
    ['full refund', 100, 100],
    ['zero string refund', '0', 0],
    ['partial string refund', '35', 35],
    ['full string refund', '100', 100],
    ['surrounding whitespace', ' 50 ', 50],
    ['leading zero percentage', '05', 5],
  ];

  for (const [label, value, expected] of validPercentages) {
    test(`accepts ${label}`, () => {
      const result = refundPercentSchema.parse(value);

      assert.equal(result, expected);
      assert.equal(Number.isInteger(result), true);
    });
  }

  test('accepts every whole percentage from zero to one hundred', () => {
    for (let value = 0; value <= 100; value += 1) {
      assert.equal(refundPercentSchema.parse(value), value);
      assert.equal(refundPercentSchema.parse(String(value)), value);
    }
  });
});

describe('T-59.3 invalid deposit refund percentages', () => {
  const invalidPercentages = [
    ['negative percentage', -1],
    ['negative string percentage', '-1'],
    ['percentage above one hundred', 101],
    ['string percentage above one hundred', '101'],
    ['excessive percentage', 1000],
    ['decimal percentage', 50.5],
    ['decimal string percentage', '50.5'],
    ['scientific notation', '1e2'],
    ['hexadecimal notation', '0x32'],
    ['percentage symbol', '50%'],
    ['positive sign', '+50'],
    ['alphabetic input', 'fifty'],
    ['mixed input', '50abc'],
    ['empty input', ''],
    ['whitespace-only input', '    '],
    ['missing percentage', undefined],
    ['null percentage', null],
    ['boolean true', true],
    ['boolean false', false],
    ['array percentage', ['50']],
    ['repeated percentage values', ['25', '75']],
    ['object percentage', { value: 50 }],
    ['NaN', Number.NaN],
    ['positive infinity', Number.POSITIVE_INFINITY],
    ['negative infinity', Number.NEGATIVE_INFINITY],
  ];

  for (const [label, value] of invalidPercentages) {
    test(`rejects ${label}`, () => {
      assert.equal(refundPercentSchema.safeParse(value).success, false);
    });
  }
});

describe('T-59.3 complete cancellation submission', () => {
  test('accepts cancellation without a refund', () => {
    const result = adminCancellationSchema.parse({
      reason: 'Customer declined the appointment',
      refundPercent: '0',
    });

    assert.equal(result.refundPercent, 0);
  });

  test('accepts cancellation with a partial refund', () => {
    const result = adminCancellationSchema.parse({
      reason: 'Agreed partial refund',
      refundPercent: '50',
    });

    assert.equal(result.refundPercent, 50);
  });

  test('accepts cancellation with a full refund', () => {
    const result = adminCancellationSchema.parse({
      reason: 'Unexpected garage closure',
      refundPercent: '100',
    });

    assert.equal(result.refundPercent, 100);
  });

  test('rejects a missing cancellation reason', () => {
    assert.equal(
      adminCancellationSchema.safeParse({
        refundPercent: '50',
      }).success,
      false,
    );
  });

  test('rejects a missing refund percentage', () => {
    assert.equal(
      adminCancellationSchema.safeParse({
        reason: 'Garage closure',
      }).success,
      false,
    );
  });

  test('rejects an empty submission', () => {
    assert.equal(adminCancellationSchema.safeParse({}).success, false);
  });

  test('rejects a null submission', () => {
    assert.equal(adminCancellationSchema.safeParse(null).success, false);
  });

  test('reports both invalid fields in one submission', () => {
    const result = adminCancellationSchema.safeParse({
      reason: '',
      refundPercent: '150',
    });

    assert.equal(result.success, false);

    const fields = result.error.issues.map((issue) => issue.path[0]);

    assert.ok(fields.includes('reason'));
    assert.ok(fields.includes('refundPercent'));
  });
});

describe('T-59.3 unexpected field protection', () => {
  test('removes forged administrator identity fields', () => {
    const result = adminCancellationSchema.parse({
      reason: 'Garage closure',
      refundPercent: '50',
      administratorId: randomUUID(),
      actorId: randomUUID(),
      role: 'SUPER_ADMIN',
    });

    assert.deepEqual(result, {
      reason: 'Garage closure',
      refundPercent: 50,
    });
  });

  test('removes browser-controlled financial fields', () => {
    const result = adminCancellationSchema.parse({
      reason: 'Garage closure',
      refundPercent: '25',
      depositPence: 999999,
      refundPence: 999999,
      balancePence: 0,
      pricePence: 0,
    });

    assert.deepEqual(result, {
      reason: 'Garage closure',
      refundPercent: 25,
    });
  });

  test('removes forged booking and ownership fields', () => {
    const result = adminCancellationSchema.parse({
      reason: 'Garage closure',
      refundPercent: '100',
      bookingId: randomUUID(),
      customerId: randomUUID(),
      vehicleId: randomUUID(),
      status: 'COMPLETED',
    });

    assert.deepEqual(result, {
      reason: 'Garage closure',
      refundPercent: 100,
    });
  });

  test('excludes CSRF tokens from parsed business input', () => {
    const result = adminCancellationSchema.parse({
      reason: 'Garage closure',
      refundPercent: '0',
      _csrf: 'synthetic-test-token',
    });

    assert.deepEqual(result, {
      reason: 'Garage closure',
      refundPercent: 0,
    });
  });

  test('does not mutate the original submission', () => {
    const input = {
      reason: '  Garage closure  ',
      refundPercent: '50',
    };

    const original = { ...input };

    adminCancellationSchema.parse(input);

    assert.deepEqual(input, original);
  });
});
