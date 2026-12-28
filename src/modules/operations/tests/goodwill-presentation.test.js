/**
 * T-67.4 goodwill refund presentation regression tests.
 *
 * US-BK-14, BR-27, W-38, F/C-2.3
 */

import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { describe, test } from 'node:test';

import {
  createGoodwillBookingSummary,
  createGoodwillFinancialSummary,
} from '../goodwill-presentation.js';

import { ConflictError, NotFoundError } from '../../../shared/errors.js';

const booking = Object.freeze({
  id: randomUUID(),
  day: '2026-12-23',
  serviceNameSnapshot: 'Basic Service',
  startAt: '2026-12-23T10:00:00.000Z',
  endAt: '2026-12-23T11:00:00.000Z',
  bayNumber: 2,
  status: 'COMPLETED',
});

describe('T-67.4 W-38 booking presentation', () => {
  test('preserves the booking identifier', () => {
    assert.equal(createGoodwillBookingSummary(booking).id, booking.id);
  });

  test('displays the booked service name', () => {
    assert.equal(createGoodwillBookingSummary(booking).serviceName, 'Basic Service');
  });

  test('displays the appointment date in UK format', () => {
    assert.equal(createGoodwillBookingSummary(booking).appointmentDate, '23 December 2026');
  });

  test('preserves the ISO schedule day', () => {
    assert.equal(createGoodwillBookingSummary(booking).day, '2026-12-23');
  });

  test('displays the winter appointment in London time', () => {
    const summary = createGoodwillBookingSummary(booking);

    assert.equal(summary.startTime, '10:00');
    assert.equal(summary.endTime, '11:00');
  });

  test('applies British Summer Time', () => {
    const summary = createGoodwillBookingSummary({
      ...booking,
      day: '2026-07-01',
      startAt: '2026-07-01T09:00:00Z',
      endAt: '2026-07-01T10:00:00Z',
    });

    assert.equal(summary.startTime, '10:00');
    assert.equal(summary.endTime, '11:00');
  });

  test('preserves the allocated service bay', () => {
    assert.equal(createGoodwillBookingSummary(booking).bayNumber, 2);
  });

  for (const minutes of [60, 120, 180]) {
    test(`displays ${minutes} minutes of service duration`, () => {
      const end = new Date(Date.parse(booking.startAt) + minutes * 60_000);

      const summary = createGoodwillBookingSummary({
        ...booking,
        endAt: end.toISOString(),
      });

      assert.equal(summary.durationMinutes, minutes);
    });
  }

  for (const [status, label] of [
    ['COMPLETED', 'Completed'],
    ['NO_SHOW', 'No-show'],
    ['UNRESOLVED', 'Unresolved'],
  ]) {
    test(`displays ${status} correctly`, () => {
      const summary = createGoodwillBookingSummary({
        ...booking,
        status,
      });

      assert.equal(summary.statusLabel, label);
      assert.equal(summary.status, status);
    });
  }

  for (const status of [
    'CONFIRMED',
    'PENDING_PAYMENT',
    'REASSIGNMENT_REQUIRED',
    'CUSTOMER_CANCELLED',
    'CANCELLED_ADMIN',
    'EXPIRED',
  ]) {
    test(`rejects ${status} presentation`, () => {
      assert.throws(
        () =>
          createGoodwillBookingSummary({
            ...booking,
            status,
          }),
        ConflictError,
      );
    });
  }

  test('rejects a missing booking', () => {
    assert.throws(() => createGoodwillBookingSummary(null), NotFoundError);
  });

  test('rejects an invalid appointment start', () => {
    assert.throws(
      () =>
        createGoodwillBookingSummary({
          ...booking,
          startAt: 'invalid',
        }),
      RangeError,
    );
  });

  test('rejects an invalid appointment end', () => {
    assert.throws(
      () =>
        createGoodwillBookingSummary({
          ...booking,
          endAt: 'invalid',
        }),
      RangeError,
    );
  });

  test('rejects a zero-duration appointment', () => {
    assert.throws(
      () =>
        createGoodwillBookingSummary({
          ...booking,
          endAt: booking.startAt,
        }),
      RangeError,
    );
  });

  test('rejects an appointment ending before its start', () => {
    assert.throws(
      () =>
        createGoodwillBookingSummary({
          ...booking,
          endAt: '2026-12-23T09:00:00Z',
        }),
      RangeError,
    );
  });

  test('excludes private booking information', () => {
    const summary = createGoodwillBookingSummary({
      ...booking,
      adminNote: 'Private information',
      vehicle: { registration: 'SYNTHETIC' },
      paymentToken: 'private-token',
    });

    assert.equal(Object.hasOwn(summary, 'adminNote'), false);
    assert.equal(Object.hasOwn(summary, 'vehicle'), false);
    assert.equal(Object.hasOwn(summary, 'paymentToken'), false);
  });
});

describe('T-67.4 financial presentation', () => {
  const amounts = [
    [0, '\u00a30.00'],
    [1, '\u00a30.01'],
    [10, '\u00a30.10'],
    [99, '\u00a30.99'],
    [100, '\u00a31.00'],
    [105, '\u00a31.05'],
    [600, '\u00a36.00'],
    [1500, '\u00a315.00'],
    [6000, '\u00a360.00'],
    [123456, '\u00a31,234.56'],
  ];

  for (const [pence, expected] of amounts) {
    test(`formats ${pence} pence correctly`, () => {
      const result = createGoodwillFinancialSummary({
        refundedPence: pence,
        refundablePence: pence,
      });

      assert.equal(result.refundedAmount, expected);
      assert.equal(result.refundableAmount, expected);
      assert.equal(result.available, true);
    });
  }

  test('permits presentation of a remaining one-penny refund', () => {
    const result = createGoodwillFinancialSummary({
      refundedPence: 5999,
      refundablePence: 1,
    });

    assert.equal(result.canRefund, true);
    assert.equal(result.message, null);
  });

  test('disables refunds when funds are exhausted', () => {
    const result = createGoodwillFinancialSummary({
      refundedPence: 6000,
      refundablePence: 0,
    });

    assert.equal(result.available, true);
    assert.equal(result.canRefund, false);
    assert.match(result.message, /no remaining refundable funds/i);
  });

  test('distinguishes unavailable information from zero funds', () => {
    const result = createGoodwillFinancialSummary(null);

    assert.equal(result.available, false);
    assert.equal(result.canRefund, false);
    assert.equal(result.refundedAmount, null);
    assert.equal(result.refundableAmount, null);
  });

  test('excludes payment tokens and gateway references', () => {
    const result = createGoodwillFinancialSummary({
      refundedPence: 100,
      refundablePence: 500,
      paymentToken: 'private-token',
      gatewayTxRef: 'private-reference',
      billingAddress: 'Private address',
    });

    assert.equal(Object.hasOwn(result, 'paymentToken'), false);
    assert.equal(Object.hasOwn(result, 'gatewayTxRef'), false);
    assert.equal(Object.hasOwn(result, 'billingAddress'), false);
  });

  test('does not mutate trusted financial information', () => {
    const financials = Object.freeze({
      refundedPence: 100,
      refundablePence: 500,
    });

    createGoodwillFinancialSummary(financials);

    assert.equal(financials.refundedPence, 100);
    assert.equal(financials.refundablePence, 500);
  });
});

describe('T-67.4 unavailable financial information protection', () => {
  const invalid = [
    ['missing amount', undefined],
    ['null amount', null],
    ['negative amount', -1],
    ['fractional pence', 1.5],
    ['numeric string', '100'],
    ['empty string', ''],
    ['boolean value', true],
    ['array', [100]],
    ['object', { amount: 100 }],
    ['NaN', Number.NaN],
    ['positive infinity', Infinity],
    ['database integer overflow', 2147483648],
  ];

  for (const [label, value] of invalid) {
    for (const field of ['refundedPence', 'refundablePence']) {
      test(`disables submission for ${field} with ${label}`, () => {
        const result = createGoodwillFinancialSummary({
          refundedPence: 0,
          refundablePence: 600,
          [field]: value,
        });

        assert.equal(result.available, false);
        assert.equal(result.canRefund, false);
        assert.equal(result.refundedAmount, null);
        assert.equal(result.refundableAmount, null);
        assert.match(result.message, /unavailable/i);
      });
    }
  }
});
