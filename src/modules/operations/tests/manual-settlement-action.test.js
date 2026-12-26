import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { describe, test } from 'node:test';

import { ForbiddenError, NotFoundError, ValidationError } from '../../../shared/errors.js';

import { recordManualSettlement } from '../manual-settlement-action.js';

function administrator() {
  return {
    id: randomUUID(),
    role: 'GARAGE_ADMIN',
  };
}

const validInput = {
  externalReference: 'TILL-107',
};

describe('T-68.4 manual settlement action authorisation', () => {
  for (const role of [
    'CUSTOMER',
    'TECHNICIAN',
    'TECH_ADMIN',
    'SUPER_ADMIN',
    'ADMIN',
    'UNKNOWN',
    'garage_admin',
    'GARAGE_ADMIN ',
    '',
  ]) {
    test(`rejects ${role || 'empty role'}`, async () => {
      await assert.rejects(
        recordManualSettlement(randomUUID(), validInput, { id: randomUUID(), role }),
        ForbiddenError,
      );
    });
  }

  for (const [description, actor] of [
    ['unauthenticated actor', null],
    ['missing actor', undefined],
    ['empty actor', {}],
    ['missing administrator ID', { role: 'GARAGE_ADMIN' }],
    ['invalid ID', { id: 'invalid', role: 'GARAGE_ADMIN' }],
    ['numeric ID', { id: 123, role: 'GARAGE_ADMIN' }],
    ['null ID', { id: null, role: 'GARAGE_ADMIN' }],
    ['array identity', [administrator()]],
  ]) {
    test(`rejects ${description}`, async () => {
      await assert.rejects(recordManualSettlement(randomUUID(), validInput, actor), ForbiddenError);
    });
  }

  test('authorises before validating booking identifiers', async () => {
    await assert.rejects(recordManualSettlement('invalid', {}, null), ForbiddenError);
  });

  test('authorises before validating external references', async () => {
    await assert.rejects(
      recordManualSettlement(randomUUID(), {}, { id: randomUUID(), role: 'TECHNICIAN' }),
      ForbiddenError,
    );
  });

  test('rejects submitted administrator identity overrides', async () => {
    await assert.rejects(
      recordManualSettlement(
        randomUUID(),
        {
          ...validInput,
          role: 'GARAGE_ADMIN',
          actorId: randomUUID(),
          processedBy: randomUUID(),
          isAdmin: true,
        },
        { id: randomUUID(), role: 'TECHNICIAN' },
      ),
      ForbiddenError,
    );
  });
});

describe('T-68.4 settlement action booking identifiers', () => {
  for (const [description, id] of [
    ['empty', ''],
    ['whitespace', '  '],
    ['malformed', 'invalid'],
    ['numeric', 123],
    ['null', null],
    ['undefined', undefined],
    ['boolean', true],
    ['array', [randomUUID()]],
    ['object', { id: randomUUID() }],
  ]) {
    test(`rejects ${description} booking identifier`, async () => {
      await assert.rejects(recordManualSettlement(id, validInput, administrator()), NotFoundError);
    });
  }
});

describe('T-68.4 BR-39 external reference enforcement', () => {
  for (const [description, reference] of [
    ['empty reference', ''],
    ['whitespace-only reference', '   '],
    ['tab-only reference', '\t\t'],
    ['newline-only reference', '\n\n'],
    ['null reference', null],
    ['missing reference', undefined],
    ['numeric reference', 123],
    ['boolean reference', true],
    ['repeated references', ['REF-01', 'REF-02']],
    ['nested reference', { value: 'REF-01' }],
    ['embedded newline', 'REF\n001'],
    ['embedded null byte', 'REF\u0000001'],
    ['embedded tab', 'REF\t001'],
    ['101-character reference', 'A'.repeat(101)],
    ['oversized reference', 'A'.repeat(2000)],
  ]) {
    test(`rejects ${description}`, async () => {
      await assert.rejects(
        recordManualSettlement(randomUUID(), { externalReference: reference }, administrator()),
        (error) => {
          assert.ok(error instanceof ValidationError);
          assert.equal(error.status, 400);
          assert.ok(error.fields.externalReference);
          return true;
        },
      );
    });
  }

  test('rejects a missing form body', async () => {
    await assert.rejects(
      recordManualSettlement(randomUUID(), undefined, administrator()),
      ValidationError,
    );
  });

  test('rejects a null form body', async () => {
    await assert.rejects(
      recordManualSettlement(randomUUID(), null, administrator()),
      ValidationError,
    );
  });

  test('financial overrides cannot replace a required reference', async () => {
    await assert.rejects(
      recordManualSettlement(
        randomUUID(),
        {
          amountPence: 5400,
          balanceStatus: 'OUTSTANDING',
          transactionType: 'MANUAL_SETTLEMENT',
          gatewayReference: 'TEST-REFERENCE',
          processedBy: randomUUID(),
        },
        administrator(),
      ),
      ValidationError,
    );
  });

  test('rejected requests preserve original form values', async () => {
    const input = Object.freeze({
      externalReference: '   ',
      amountPence: 999999,
    });

    await assert.rejects(
      recordManualSettlement(randomUUID(), input, administrator()),
      ValidationError,
    );

    assert.deepEqual(input, {
      externalReference: '   ',
      amountPence: 999999,
    });
  });
});
