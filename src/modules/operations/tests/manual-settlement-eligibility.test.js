import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { describe, test } from 'node:test';

import { ForbiddenError, NotFoundError, ConflictError } from '../../../shared/errors.js';

import {
  requireSettlementAdmin,
  isSettlementEligible,
  requireOutstandingBooking,
  prepareSettlementRequest,
} from '../manual-settlement-eligibility.js';

function administrator() {
  return {
    id: randomUUID(),
    role: 'GARAGE_ADMIN',
  };
}

describe('T-68.4 administrator authorisation', () => {
  test('accepts an authenticated garage administrator', () => {
    const actor = administrator();

    assert.deepEqual(requireSettlementAdmin(actor), actor);
  });

  for (const role of [
    'CUSTOMER',
    'TECHNICIAN',
    'TECH_ADMIN',
    'SUPER_ADMIN',
    'ADMIN',
    'UNKNOWN',
    'garage_admin',
    'Garage_Admin',
    'GARAGE_ADMIN ',
    ' GARAGE_ADMIN',
    '',
    null,
    undefined,
    true,
    123,
  ]) {
    test(`rejects unauthorised role ${String(role)}`, () => {
      assert.throws(
        () =>
          requireSettlementAdmin({
            id: randomUUID(),
            role,
          }),
        ForbiddenError,
      );
    });
  }

  for (const [description, actor] of [
    ['missing actor', undefined],
    ['null actor', null],
    ['empty actor', {}],
    ['array actor', []],
    ['string actor', 'GARAGE_ADMIN'],
    ['numeric actor', 123],
    ['boolean actor', true],
    ['missing role', { id: randomUUID() }],
    ['missing administrator ID', { role: 'GARAGE_ADMIN' }],
  ]) {
    test(`rejects ${description}`, () => {
      assert.throws(() => requireSettlementAdmin(actor), ForbiddenError);
    });
  }

  for (const [description, id] of [
    ['empty', ''],
    ['whitespace', '   '],
    ['malformed', 'invalid'],
    ['numeric', 123],
    ['null', null],
    ['undefined', undefined],
    ['boolean', true],
    ['array', [randomUUID()]],
    ['object', { id: randomUUID() }],
    ['whitespace-prefixed', ` ${randomUUID()}`],
  ]) {
    test(`rejects ${description} administrator identifier`, () => {
      assert.throws(
        () =>
          requireSettlementAdmin({
            id,
            role: 'GARAGE_ADMIN',
          }),
        ForbiddenError,
      );
    });
  }
});

describe('T-68.4 BR-39 balance eligibility', () => {
  test('accepts an outstanding balance', () => {
    assert.equal(isSettlementEligible('OUTSTANDING'), true);
  });

  test('permits an outstanding booking', () => {
    assert.doesNotThrow(() =>
      requireOutstandingBooking({
        balanceStatus: 'OUTSTANDING',
      }),
    );
  });

  for (const [description, status] of [
    ['awaiting deposit', 'AWAITING_DEPOSIT'],
    ['deposit paid', 'DEPOSIT_PAID'],
    ['already settled', 'SETTLED'],
    ['unknown status', 'UNKNOWN'],
    ['lowercase status', 'outstanding'],
    ['padded status', ' OUTSTANDING '],
    ['empty status', ''],
    ['null status', null],
    ['missing status', undefined],
    ['numeric status', 1],
    ['boolean status', true],
    ['array status', ['OUTSTANDING']],
    ['object status', { value: 'OUTSTANDING' }],
  ]) {
    test(`rejects ${description}`, () => {
      assert.equal(isSettlementEligible(status), false);

      assert.throws(
        () =>
          requireOutstandingBooking({
            balanceStatus: status,
          }),
        ConflictError,
      );
    });
  }

  test('rejects a missing booking', () => {
    assert.throws(() => requireOutstandingBooking(null), NotFoundError);
  });

  test('rejects an undefined booking', () => {
    assert.throws(() => requireOutstandingBooking(undefined), NotFoundError);
  });

  test('rejects a booking without financial status', () => {
    assert.throws(() => requireOutstandingBooking({ id: randomUUID() }), ConflictError);
  });

  test('does not mutate an eligible booking', () => {
    const booking = Object.freeze({
      id: randomUUID(),
      balanceStatus: 'OUTSTANDING',
      balancePence: 5400,
    });

    const before = { ...booking };

    requireOutstandingBooking(booking);

    assert.deepEqual(booking, before);
  });
});

describe('T-68.4 settlement request preparation', () => {
  test('returns the validated booking and administrator identity', () => {
    const actor = administrator();
    const bookingId = randomUUID();

    assert.deepEqual(prepareSettlementRequest(bookingId, actor), { bookingId, actor });
  });

  for (const [description, id] of [
    ['empty', ''],
    ['whitespace', '  '],
    ['malformed', 'invalid-booking'],
    ['numeric', 123],
    ['null', null],
    ['undefined', undefined],
    ['boolean', true],
    ['array', [randomUUID()]],
    ['object', { id: randomUUID() }],
  ]) {
    test(`rejects ${description} booking identifier`, () => {
      assert.throws(() => prepareSettlementRequest(id, administrator()), NotFoundError);
    });
  }

  test('authorises before validating a malformed booking ID', () => {
    assert.throws(() => prepareSettlementRequest('invalid', null), ForbiddenError);
  });

  test('authorises technician before booking ID validation', () => {
    assert.throws(
      () =>
        prepareSettlementRequest('invalid', {
          id: randomUUID(),
          role: 'TECHNICIAN',
        }),
      ForbiddenError,
    );
  });

  test('returns a new administrator identity object', () => {
    const actor = administrator();

    const result = prepareSettlementRequest(randomUUID(), actor);

    assert.notEqual(result.actor, actor);
    assert.deepEqual(result.actor, actor);
  });

  test('does not mutate the session identity', () => {
    const actor = Object.freeze(administrator());
    const before = { ...actor };

    prepareSettlementRequest(randomUUID(), actor);

    assert.deepEqual(actor, before);
  });
});

describe('T-68.4 trusted identity and financial field exclusion', () => {
  for (const [field, value] of [
    ['processedBy', randomUUID()],
    ['processed_by', randomUUID()],
    ['administratorId', randomUUID()],
    ['actorId', randomUUID()],
    ['bookingId', randomUUID()],
    ['balancePence', 0],
    ['amountPence', 999999],
    ['depositPence', 999999],
    ['balanceStatus', 'OUTSTANDING'],
    ['transactionStatus', 'SUCCEEDED'],
    ['paymentToken', 'synthetic-token'],
    ['gatewayReference', 'synthetic-reference'],
    ['externalReference', 'synthetic-receipt'],
    ['idempotencyKey', randomUUID()],
    ['invoiceNumber', 'INV-TEST-001'],
    ['eligible', true],
    ['isAdmin', true],
  ]) {
    test(`excludes unexpected ${field}`, () => {
      const actor = administrator();
      const bookingId = randomUUID();

      const result = prepareSettlementRequest(bookingId, {
        ...actor,
        [field]: value,
      });

      assert.deepEqual(result, {
        bookingId,
        actor,
      });
    });
  }

  test('rejects a technician with additional administrator flags', () => {
    assert.throws(
      () =>
        prepareSettlementRequest(randomUUID(), {
          id: randomUUID(),
          role: 'TECHNICIAN',
          isAdmin: true,
          administratorRole: 'GARAGE_ADMIN',
          eligible: true,
        }),
      ForbiddenError,
    );
  });
});
