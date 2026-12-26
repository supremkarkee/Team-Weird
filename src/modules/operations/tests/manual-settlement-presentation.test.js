import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { describe, test } from 'node:test';

import { ConflictError, NotFoundError } from '../../../shared/errors.js';

import { createSettlementPresentation } from '../manual-settlement-presentation.js';

function fixture() {
  const id = randomUUID();

  return {
    booking: {
      id,
      serviceNameSnapshot: 'Basic Service',
      startAt: '2026-12-28T11:00:00.000Z',
      endAt: '2026-12-28T12:00:00.000Z',
      bayNumber: 2,
      status: 'COMPLETED',
      balanceStatus: 'OUTSTANDING',
    },
    financials: {
      bookingId: id,
      balancePence: 5400,
    },
  };
}

describe('T-68.4 W-37 settlement presentation', () => {
  test('returns the complete restricted presentation', () => {
    const { booking, financials } = fixture();

    assert.deepEqual(createSettlementPresentation(booking, financials), {
      bookingId: booking.id,
      serviceName: 'Basic Service',
      appointmentDate: '28 December 2026',
      startTime: '11:00',
      endTime: '12:00',
      bayNumber: 2,
      balanceStatus: 'OUTSTANDING',
      balanceLabel: 'Outstanding',
      outstandingAmount: '\u00a354.00',
    });
  });

  test('preserves the original service description', () => {
    const { booking, financials } = fixture();

    booking.serviceNameSnapshot = 'Full Service and Inspection';

    const result = createSettlementPresentation(booking, financials);

    assert.equal(result.serviceName, booking.serviceNameSnapshot);
  });

  test('preserves the original service bay', () => {
    const { booking, financials } = fixture();

    booking.bayNumber = 4;

    assert.equal(createSettlementPresentation(booking, financials).bayNumber, 4);
  });

  test('uses the authoritative financial amount', () => {
    const { booking, financials } = fixture();

    booking.balancePence = 1;

    const result = createSettlementPresentation(booking, financials);

    assert.equal(result.outstandingAmount, '\u00a354.00');
  });

  test('does not mutate booking or financial information', () => {
    const { booking, financials } = fixture();

    Object.freeze(booking);
    Object.freeze(financials);

    const before = structuredClone({ booking, financials });

    createSettlementPresentation(booking, financials);

    assert.deepEqual({ booking, financials }, before);
  });
});

describe('T-68.4 settlement currency precision', () => {
  for (const [amount, expected] of [
    [1, '\u00a30.01'],
    [5, '\u00a30.05'],
    [10, '\u00a30.10'],
    [99, '\u00a30.99'],
    [100, '\u00a31.00'],
    [101, '\u00a31.01'],
    [150, '\u00a31.50'],
    [999, '\u00a39.99'],
    [5400, '\u00a354.00'],
    [10800, '\u00a3108.00'],
    [16200, '\u00a3162.00'],
    [100000, '\u00a31,000.00'],
    [123456, '\u00a31,234.56'],
    [2147483647, '\u00a321,474,836.47'],
  ]) {
    test(`formats ${amount} pence correctly`, () => {
      const { booking, financials } = fixture();

      financials.balancePence = amount;

      const result = createSettlementPresentation(booking, financials);

      assert.equal(result.outstandingAmount, expected);
    });
  }
});

describe('T-68.4 London appointment presentation', () => {
  for (const [description, startAt, endAt, date, start, end] of [
    [
      'winter appointment',
      '2026-12-28T11:00:00Z',
      '2026-12-28T12:00:00Z',
      '28 December 2026',
      '11:00',
      '12:00',
    ],
    [
      'summer appointment',
      '2026-07-06T10:00:00Z',
      '2026-07-06T11:00:00Z',
      '6 July 2026',
      '11:00',
      '12:00',
    ],
    [
      'explicit summer offset',
      '2026-07-06T11:00:00+01:00',
      '2026-07-06T12:00:00+01:00',
      '6 July 2026',
      '11:00',
      '12:00',
    ],
    [
      'historical appointment',
      '2020-01-06T09:00:00Z',
      '2020-01-06T10:00:00Z',
      '6 January 2020',
      '09:00',
      '10:00',
    ],
    [
      'leap day',
      '2024-02-29T09:00:00Z',
      '2024-02-29T11:00:00Z',
      '29 February 2024',
      '09:00',
      '11:00',
    ],
    [
      'spring clock transition',
      '2026-03-29T00:30:00Z',
      '2026-03-29T01:30:00Z',
      '29 March 2026',
      '00:30',
      '02:30',
    ],
    [
      'autumn clock transition',
      '2026-10-25T00:30:00Z',
      '2026-10-25T02:30:00Z',
      '25 October 2026',
      '01:30',
      '02:30',
    ],
    [
      'summer local date transition',
      '2026-07-05T23:30:00Z',
      '2026-07-06T00:30:00Z',
      '6 July 2026',
      '00:30',
      '01:30',
    ],
  ]) {
    test(`handles ${description}`, () => {
      const { booking, financials } = fixture();

      const result = createSettlementPresentation({ ...booking, startAt, endAt }, financials);

      assert.equal(result.appointmentDate, date);
      assert.equal(result.startTime, start);
      assert.equal(result.endTime, end);
    });
  }
});

describe('T-68.4 financial presentation safeguards', () => {
  for (const [description, amount] of [
    ['zero', 0],
    ['negative', -1],
    ['fractional', 1.5],
    ['numeric string', '5400'],
    ['currency string', '54.00'],
    ['null', null],
    ['undefined', undefined],
    ['boolean', true],
    ['array', [5400]],
    ['object', { value: 5400 }],
    ['NaN', Number.NaN],
    ['infinity', Infinity],
    ['database overflow', 2147483648],
  ]) {
    test(`rejects ${description} financial amount`, () => {
      const { booking, financials } = fixture();

      assert.throws(
        () => createSettlementPresentation(booking, { ...financials, balancePence: amount }),
        ConflictError,
      );
    });
  }

  test('rejects missing financial information', () => {
    const { booking } = fixture();

    assert.throws(() => createSettlementPresentation(booking, null), ConflictError);
  });

  test('rejects financial information for another booking', () => {
    const { booking, financials } = fixture();

    assert.throws(
      () => createSettlementPresentation(booking, { ...financials, bookingId: randomUUID() }),
      ConflictError,
    );
  });

  test('rejects a missing booking', () => {
    const { financials } = fixture();

    assert.throws(() => createSettlementPresentation(null, financials), NotFoundError);
  });

  test('accepts matching UUIDs with different letter casing', () => {
    const { booking, financials } = fixture();

    financials.bookingId = booking.id.toUpperCase();

    const result = createSettlementPresentation(booking, financials);

    assert.equal(result.bookingId, booking.id);
  });

  for (const status of ['AWAITING_DEPOSIT', 'DEPOSIT_PAID', 'SETTLED', 'UNKNOWN', null]) {
    test(`rejects balance status ${String(status)}`, () => {
      const { booking, financials } = fixture();

      assert.throws(
        () => createSettlementPresentation({ ...booking, balanceStatus: status }, financials),
        ConflictError,
      );
    });
  }
});

describe('T-68.4 appointment integrity', () => {
  for (const [description, value] of [
    ['missing', undefined],
    ['null', null],
    ['empty', ''],
    ['invalid date', 'invalid'],
    ['timezone-free timestamp', '2026-12-28T11:00:00'],
    ['numeric timestamp', 123],
    ['invalid instant', 'invalidZ'],
  ]) {
    test(`rejects ${description} appointment start`, () => {
      const { booking, financials } = fixture();

      assert.throws(
        () => createSettlementPresentation({ ...booking, startAt: value }, financials),
        ConflictError,
      );
    });
  }

  test('rejects a missing appointment end', () => {
    const { booking, financials } = fixture();

    assert.throws(
      () => createSettlementPresentation({ ...booking, endAt: null }, financials),
      ConflictError,
    );
  });

  test('rejects an appointment ending before its start', () => {
    const { booking, financials } = fixture();

    assert.throws(
      () =>
        createSettlementPresentation(
          {
            ...booking,
            endAt: '2026-12-28T10:00:00Z',
          },
          financials,
        ),
      ConflictError,
    );
  });

  test('rejects a zero-duration appointment', () => {
    const { booking, financials } = fixture();

    assert.throws(
      () => createSettlementPresentation({ ...booking, endAt: booking.startAt }, financials),
      ConflictError,
    );
  });
});

describe('T-68.4 restricted settlement presentation', () => {
  test('excludes private booking and gateway information', () => {
    const { booking, financials } = fixture();

    const result = createSettlementPresentation(
      {
        ...booking,
        adminNote: 'PRIVATE_ADMIN_NOTE',
        customerId: 'PRIVATE_CUSTOMER',
        technicianId: 'PRIVATE_TECHNICIAN',
        vehicleId: 'PRIVATE_VEHICLE',
        registrationSnapshot: 'PRIVATE_REGISTRATION',
      },
      {
        ...financials,
        gatewayReference: 'PRIVATE_GATEWAY',
        paymentToken: 'PRIVATE_TOKEN',
        lastErrorCode: 'PRIVATE_ERROR',
      },
    );

    const output = JSON.stringify(result);

    assert.ok(!output.includes('PRIVATE_'));
  });

  test('does not expose raw financial records', () => {
    const { booking, financials } = fixture();

    const result = createSettlementPresentation(booking, financials);

    assert.equal(Object.hasOwn(result, 'balancePence'), false);
    assert.equal(Object.hasOwn(result, 'paymentToken'), false);
    assert.equal(Object.hasOwn(result, 'gatewayReference'), false);
    assert.equal(Object.hasOwn(result, 'financials'), false);
  });
});
