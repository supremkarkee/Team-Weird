/**
 * T-67.4 goodwill refund authorisation regression tests.
 *
 * US-BK-14, BR-27, MS-BK-09, W-38, F/C-2.3
 */

import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { describe, test } from 'node:test';

import {
  requireGoodwillAdmin,
  isGoodwillStatusEligible,
  requireGoodwillEligibleBooking,
  prepareGoodwillRequest,
} from '../goodwill-eligibility.js';

import { ConflictError, ForbiddenError, NotFoundError } from '../../../shared/errors.js';

const admin = Object.freeze({
  id: randomUUID(),
  role: 'GARAGE_ADMIN',
});

const bookingId = randomUUID();

describe('T-67.4 garage administrator authorisation', () => {
  test('accepts a valid garage administrator', () => {
    assert.doesNotThrow(() => requireGoodwillAdmin(admin));
  });

  for (const role of [
    'CUSTOMER',
    'TECHNICIAN',
    'TECH_ADMIN',
    'SUPER_ADMIN',
    'UNKNOWN',
    'garage_admin',
    'Garage_Admin',
    'GARAGE_ADMIN ',
    ' GARAGE_ADMIN',
    '',
    null,
    undefined,
  ]) {
    test(`rejects role ${JSON.stringify(role)}`, () => {
      assert.throws(
        () =>
          requireGoodwillAdmin({
            id: randomUUID(),
            role,
          }),
        ForbiddenError,
      );
    });
  }

  const invalidActors = [
    ['missing actor', undefined],
    ['null actor', null],
    ['empty actor', {}],
    ['missing role', { id: randomUUID() }],
    ['missing identity', { role: 'GARAGE_ADMIN' }],
    ['empty identity', { ...admin, id: '' }],
    ['whitespace identity', { ...admin, id: '   ' }],
    ['malformed identity', { ...admin, id: 'invalid' }],
    ['numeric identity', { ...admin, id: 123 }],
    ['boolean identity', { ...admin, id: true }],
    ['null identity', { ...admin, id: null }],
    ['array identity', { ...admin, id: [admin.id] }],
    ['object identity', { ...admin, id: {} }],
  ];

  for (const [label, actor] of invalidActors) {
    test(`rejects ${label}`, () => {
      assert.throws(() => requireGoodwillAdmin(actor), ForbiddenError);
    });
  }
});

describe('T-67.4 BR-27 booking status eligibility', () => {
  for (const status of ['COMPLETED', 'NO_SHOW', 'UNRESOLVED']) {
    test(`permits ${status} bookings`, () => {
      assert.equal(isGoodwillStatusEligible(status), true);

      assert.doesNotThrow(() => requireGoodwillEligibleBooking({ status }));
    });
  }

  for (const status of [
    'CONFIRMED',
    'REASSIGNMENT_REQUIRED',
    'PENDING_PAYMENT',
    'CUSTOMER_CANCELLED',
    'CANCELLED_ADMIN',
    'EXPIRED',
    'UNKNOWN',
    'completed',
    'no_show',
    'unresolved',
    'COMPLETED ',
    '',
    null,
    undefined,
    true,
    123,
    ['COMPLETED'],
    { status: 'COMPLETED' },
  ]) {
    test(`rejects status ${JSON.stringify(status)}`, () => {
      assert.equal(isGoodwillStatusEligible(status), false);

      assert.throws(() => requireGoodwillEligibleBooking({ status }), ConflictError);
    });
  }

  test('rejects a missing booking', () => {
    assert.throws(() => requireGoodwillEligibleBooking(undefined), NotFoundError);
  });

  test('rejects a null booking', () => {
    assert.throws(() => requireGoodwillEligibleBooking(null), NotFoundError);
  });

  test('rejects a booking without a status', () => {
    assert.throws(() => requireGoodwillEligibleBooking({}), ConflictError);
  });

  test('does not accept an eligibility override', () => {
    assert.throws(
      () =>
        requireGoodwillEligibleBooking({
          status: 'CONFIRMED',
          eligible: true,
          refundablePence: 999999,
        }),
      ConflictError,
    );
  });

  test('does not mutate an eligible booking', () => {
    const booking = Object.freeze({
      status: 'COMPLETED',
      depositPence: 600,
    });

    requireGoodwillEligibleBooking(booking);

    assert.equal(booking.status, 'COMPLETED');
    assert.equal(booking.depositPence, 600);
  });
});

describe('T-67.4 authorisation precedence', () => {
  for (const role of ['CUSTOMER', 'TECHNICIAN', 'TECH_ADMIN', 'SUPER_ADMIN']) {
    test(`rejects ${role} before identifier validation`, () => {
      assert.throws(
        () =>
          prepareGoodwillRequest('invalid', {
            id: randomUUID(),
            role,
          }),
        ForbiddenError,
      );
    });
  }

  test('rejects an unauthenticated malformed request', () => {
    assert.throws(() => prepareGoodwillRequest('invalid', null), ForbiddenError);
  });

  test('rejects a malformed booking for an authorised actor', () => {
    assert.throws(() => prepareGoodwillRequest('invalid', admin), NotFoundError);
  });

  test('rejects a missing booking identifier', () => {
    assert.throws(() => prepareGoodwillRequest(undefined, admin), NotFoundError);
  });
});

describe('T-67.4 trusted goodwill request preparation', () => {
  test('retains the validated booking identifier', () => {
    const result = prepareGoodwillRequest(bookingId, admin);

    assert.equal(result.bookingId, bookingId);
  });

  test('retains the authenticated administrator', () => {
    const result = prepareGoodwillRequest(bookingId, admin);

    assert.deepEqual(result.actor, admin);
  });

  test('creates an independent actor object', () => {
    const result = prepareGoodwillRequest(bookingId, admin);

    assert.notStrictEqual(result.actor, admin);
  });

  const unexpectedFields = [
    ['administrator override', 'administratorId', randomUUID()],
    ['booking override', 'bookingId', randomUUID()],
    ['customer identity', 'customerId', randomUUID()],
    ['refund percentage', 'refundPercent', 100],
    ['refund amount', 'amountPence', 999999],
    ['collected amount', 'collectedPence', 999999],
    ['remaining refundable amount', 'refundablePence', 999999],
    ['previous refunds', 'refundedPence', 0],
    ['payment token', 'paymentToken', 'untrusted'],
    ['gateway reference', 'gatewayTransactionId', 'untrusted'],
    ['payment destination', 'refundDestination', 'untrusted'],
    ['eligibility override', 'eligible', true],
    ['booking status', 'bookingStatus', 'COMPLETED'],
  ];

  for (const [label, key, value] of unexpectedFields) {
    test(`excludes unexpected ${label}`, () => {
      const result = prepareGoodwillRequest(bookingId, {
        ...admin,
        [key]: value,
      });

      assert.deepEqual(result, {
        bookingId,
        actor: {
          id: admin.id,
          role: admin.role,
        },
      });
    });
  }
});
