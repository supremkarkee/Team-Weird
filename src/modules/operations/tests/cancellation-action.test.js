/**
 * T-59.3 / #97
 * Administrator cancellation action security tests.
 *
 * US-BK-13, BR-26, BR-28, W-33.
 */

import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { describe, test } from 'node:test';

import { ForbiddenError, NotFoundError, ValidationError } from '../../../shared/errors.js';

import { cancelBookingAsAdmin } from '../cancellation-action.js';

const admin = {
  id: randomUUID(),
  role: 'GARAGE_ADMIN',
};

const bookingId = randomUUID();

const validInput = {
  reason: 'Unexpected garage closure',
  refundPercent: '50',
};

describe('T-59.3 cancellation action authorisation', () => {
  for (const role of [
    'CUSTOMER',
    'TECHNICIAN',
    'TECH_ADMIN',
    'SUPER_ADMIN',
    'UNKNOWN',
    'garage_admin',
    'GARAGE_ADMIN ',
    '',
  ]) {
    test(`rejects role ${JSON.stringify(role)}`, async () => {
      await assert.rejects(
        cancelBookingAsAdmin(bookingId, validInput, {
          id: randomUUID(),
          role,
        }),
        ForbiddenError,
      );
    });
  }

  for (const [label, actor] of [
    ['missing session', undefined],
    ['null session', null],
    ['empty session', {}],
    ['missing administrator ID', { role: 'GARAGE_ADMIN' }],
    ['missing administrator role', { id: randomUUID() }],
    [
      'invalid administrator ID',
      {
        id: 'invalid',
        role: 'GARAGE_ADMIN',
      },
    ],
    [
      'numeric administrator ID',
      {
        id: 123,
        role: 'GARAGE_ADMIN',
      },
    ],
  ]) {
    test(`rejects ${label}`, async () => {
      await assert.rejects(cancelBookingAsAdmin(bookingId, validInput, actor), ForbiddenError);
    });
  }

  test('checks authorisation before booking validation', async () => {
    await assert.rejects(cancelBookingAsAdmin('invalid', validInput, null), ForbiddenError);
  });

  test('checks authorisation before submission validation', async () => {
    await assert.rejects(cancelBookingAsAdmin(bookingId, {}, null), ForbiddenError);
  });
});

describe('T-59.3 cancellation action booking identifiers', () => {
  for (const [label, identifier] of [
    ['empty identifier', ''],
    ['whitespace identifier', '   '],
    ['malformed identifier', 'invalid'],
    ['missing identifier', undefined],
    ['null identifier', null],
    ['numeric identifier', 123],
    ['boolean identifier', true],
    ['array identifier', []],
    ['object identifier', {}],
    ['truncated identifier', bookingId.slice(0, -1)],
    ['identifier with surrounding spaces', ` ${bookingId} `],
  ]) {
    test(`rejects ${label}`, async () => {
      await assert.rejects(cancelBookingAsAdmin(identifier, validInput, admin), NotFoundError);
    });
  }

  test('checks booking identifier before form validation', async () => {
    await assert.rejects(cancelBookingAsAdmin('invalid', {}, admin), NotFoundError);
  });
});

describe('T-59.3 mandatory cancellation reasons', () => {
  for (const [label, reason] of [
    ['empty reason', ''],
    ['whitespace reason', '   '],
    ['tab-only reason', '\t'],
    ['newline-only reason', '\n'],
    ['missing reason', undefined],
    ['null reason', null],
    ['numeric reason', 123],
    ['boolean reason', true],
    ['array reason', []],
    ['object reason', {}],
    ['501-character reason', 'a'.repeat(501)],
    ['excessively long reason', 'a'.repeat(10000)],
  ]) {
    test(`rejects ${label}`, async () => {
      await assert.rejects(
        cancelBookingAsAdmin(
          bookingId,
          {
            reason,
            refundPercent: '50',
          },
          admin,
        ),
        ValidationError,
      );
    });
  }
});

describe('T-59.3 cancellation refund restrictions', () => {
  for (const [label, refundPercent] of [
    ['negative percentage', -1],
    ['negative string percentage', '-1'],
    ['percentage above maximum', 101],
    ['string percentage above maximum', '101'],
    ['decimal percentage', 50.5],
    ['decimal string percentage', '50.5'],
    ['scientific notation', '1e2'],
    ['hexadecimal notation', '0x32'],
    ['percentage symbol', '50%'],
    ['alphabetic value', 'abc'],
    ['empty value', ''],
    ['whitespace value', '   '],
    ['missing percentage', undefined],
    ['null percentage', null],
    ['boolean true', true],
    ['boolean false', false],
    ['array percentage', []],
    ['repeated percentage values', ['0', '100']],
    ['object percentage', {}],
    ['NaN percentage', Number.NaN],
    ['positive infinity', Number.POSITIVE_INFINITY],
    ['negative infinity', Number.NEGATIVE_INFINITY],
  ]) {
    test(`rejects ${label}`, async () => {
      await assert.rejects(
        cancelBookingAsAdmin(
          bookingId,
          {
            reason: 'Unexpected garage closure',
            refundPercent,
          },
          admin,
        ),
        ValidationError,
      );
    });
  }
});

describe('T-59.3 cancellation submission protection', () => {
  test('rejects an empty submission', async () => {
    await assert.rejects(cancelBookingAsAdmin(bookingId, {}, admin), ValidationError);
  });

  test('rejects a null submission', async () => {
    await assert.rejects(cancelBookingAsAdmin(bookingId, null, admin), ValidationError);
  });

  test('rejects a missing submission', async () => {
    await assert.rejects(cancelBookingAsAdmin(bookingId, undefined, admin), ValidationError);
  });

  test('rejects an array submission', async () => {
    await assert.rejects(cancelBookingAsAdmin(bookingId, [], admin), ValidationError);
  });

  test('rejects forged administrator privileges', async () => {
    await assert.rejects(
      cancelBookingAsAdmin(
        bookingId,
        {
          ...validInput,
          administratorId: admin.id,
          role: 'GARAGE_ADMIN',
        },
        {
          id: randomUUID(),
          role: 'TECHNICIAN',
        },
      ),
      ForbiddenError,
    );
  });

  test('rejects forged identity without a trusted session', async () => {
    await assert.rejects(
      cancelBookingAsAdmin(
        bookingId,
        {
          ...validInput,
          actor: admin,
          administratorId: admin.id,
        },
        null,
      ),
      ForbiddenError,
    );
  });

  test('financial fields cannot replace a refund percentage', async () => {
    await assert.rejects(
      cancelBookingAsAdmin(
        bookingId,
        {
          reason: 'Unexpected garage closure',
          depositPence: 10000,
          refundPence: 10000,
        },
        admin,
      ),
      ValidationError,
    );
  });

  test('administrator notes cannot replace a reason', async () => {
    await assert.rejects(
      cancelBookingAsAdmin(
        bookingId,
        {
          adminNote: 'Garage closure',
          refundPercent: '50',
        },
        admin,
      ),
      ValidationError,
    );
  });

  test('submitted booking ID cannot replace invalid route ID', async () => {
    await assert.rejects(
      cancelBookingAsAdmin(
        'invalid',
        {
          ...validInput,
          bookingId,
        },
        admin,
      ),
      NotFoundError,
    );
  });

  test('invalid submission leaves original input unchanged', async () => {
    const input = {
      reason: '  Garage closure  ',
      refundPercent: '101',
    };

    const original = { ...input };

    await assert.rejects(cancelBookingAsAdmin(bookingId, input, admin), ValidationError);

    assert.deepEqual(input, original);
  });
});
