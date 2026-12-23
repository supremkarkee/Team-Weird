// T-58.3, US-BK-12, BR-35, BR-47, W-32, #96
// Verify administrator authorisation and booking eligibility.

import assert from 'node:assert/strict';
import { describe, test } from 'node:test';

import { ConflictError, ForbiddenError, NotFoundError } from '../../../shared/errors.js';

import { getEligibleBooking } from '../reassignment-service.js';

const bookingId = '123e4567-e89b-42d3-a456-426614174000';

const administrator = {
  id: '987e6543-e21b-42d3-a456-426614174001',
  role: 'GARAGE_ADMIN',
};

function createBooking(status) {
  return {
    id: bookingId,
    day: '2027-01-12',
    start_at: new Date('2027-01-12T10:00:00Z'),
    end_at: new Date('2027-01-12T11:00:00Z'),
    service_name_snapshot: 'Basic Service',
    technician_id: '123e4567-e89b-42d3-a456-426614174002',
    bay_number: 1,
    status,
    balance_status: 'UNPAID',
    registration_snapshot: null,
    vehicle_id: null,
    customer_id: null,
    admin_note: 'Synthetic garage booking',
  };
}

function createDatabase(status) {
  return {
    query: async (_text, values) => {
      assert.deepEqual(values, [bookingId]);

      return {
        rows: [createBooking(status)],
      };
    },
  };
}

function forbiddenDatabase() {
  return {
    query: async () => {
      assert.fail('Unauthorised requests must not access the database.');
    },
  };
}

describe('T-58.3 administrator authorisation', () => {
  for (const role of ['CUSTOMER', 'TECHNICIAN', 'TECH_ADMIN', 'SUPER_ADMIN', 'UNKNOWN']) {
    test(`denies access to ${role}`, async () => {
      const actor = {
        ...administrator,
        role,
      };

      await assert.rejects(
        getEligibleBooking(bookingId, actor, {
          db: forbiddenDatabase(),
        }),
        ForbiddenError,
      );
    });
  }

  test('rejects a missing session actor', async () => {
    await assert.rejects(
      getEligibleBooking(bookingId, undefined, {
        db: forbiddenDatabase(),
      }),
      ForbiddenError,
    );
  });

  test('rejects a null session actor', async () => {
    await assert.rejects(
      getEligibleBooking(bookingId, null, {
        db: forbiddenDatabase(),
      }),
      ForbiddenError,
    );
  });

  test('rejects an administrator without an identity', async () => {
    await assert.rejects(
      getEligibleBooking(bookingId, { role: 'GARAGE_ADMIN' }, { db: forbiddenDatabase() }),
      ForbiddenError,
    );
  });

  test('rejects a malformed administrator UUID', async () => {
    await assert.rejects(
      getEligibleBooking(
        bookingId,
        { ...administrator, id: 'invalid-id' },
        { db: forbiddenDatabase() },
      ),
      ForbiddenError,
    );
  });

  test('rejects a numeric administrator identity', async () => {
    await assert.rejects(
      getEligibleBooking(bookingId, { ...administrator, id: 123 }, { db: forbiddenDatabase() }),
      ForbiddenError,
    );
  });

  test('rejects a missing administrator role', async () => {
    await assert.rejects(
      getEligibleBooking(bookingId, { id: administrator.id }, { db: forbiddenDatabase() }),
      ForbiddenError,
    );
  });

  test('rejects an incorrectly capitalised role', async () => {
    await assert.rejects(
      getEligibleBooking(
        bookingId,
        { ...administrator, role: 'garage_admin' },
        { db: forbiddenDatabase() },
      ),
      ForbiddenError,
    );
  });
});

describe('T-58.3 eligible booking states', () => {
  for (const status of ['CONFIRMED', 'REASSIGNMENT_REQUIRED']) {
    test(`allows a ${status} booking`, async () => {
      const booking = await getEligibleBooking(bookingId, administrator, {
        db: createDatabase(status),
      });

      assert.equal(booking.id, bookingId);
      assert.equal(booking.status, status);
      assert.equal(booking.serviceNameSnapshot, 'Basic Service');
      assert.equal(booking.bayNumber, 1);
    });
  }
});

describe('T-58.3 ineligible booking states', () => {
  for (const status of [
    'PENDING_PAYMENT',
    'COMPLETED',
    'NO_SHOW',
    'CUSTOMER_CANCELLED',
    'CANCELLED_ADMIN',
    'EXPIRED',
    'UNRESOLVED',
    'UNKNOWN',
  ]) {
    test(`rejects a ${status} booking`, async () => {
      await assert.rejects(
        getEligibleBooking(bookingId, administrator, {
          db: createDatabase(status),
        }),
        {
          name: ConflictError.name,
          message: 'not_movable',
        },
      );
    });
  }
});

describe('T-58.3 booking lookup protection', () => {
  test('rejects a booking that does not exist', async () => {
    const db = {
      query: async () => ({ rows: [] }),
    };

    await assert.rejects(getEligibleBooking(bookingId, administrator, { db }), NotFoundError);
  });

  test('rejects a malformed booking identifier before querying', async () => {
    await assert.rejects(
      getEligibleBooking('invalid-booking', administrator, {
        db: forbiddenDatabase(),
      }),
      NotFoundError,
    );
  });

  test('rejects an empty booking identifier', async () => {
    await assert.rejects(
      getEligibleBooking('', administrator, {
        db: forbiddenDatabase(),
      }),
      NotFoundError,
    );
  });

  test('rejects a missing booking identifier', async () => {
    await assert.rejects(
      getEligibleBooking(undefined, administrator, {
        db: forbiddenDatabase(),
      }),
      NotFoundError,
    );
  });

  test('rejects a non-string booking identifier', async () => {
    await assert.rejects(
      getEligibleBooking(123, administrator, {
        db: forbiddenDatabase(),
      }),
      NotFoundError,
    );
  });

  test('checks authorisation before booking validity', async () => {
    await assert.rejects(
      getEligibleBooking(
        'invalid-booking',
        { ...administrator, role: 'TECHNICIAN' },
        { db: forbiddenDatabase() },
      ),
      ForbiddenError,
    );
  });
});

describe('T-58.3 database failure handling', () => {
  test('propagates database failures without granting eligibility', async () => {
    const failure = new Error('Synthetic database failure');

    const db = {
      query: async () => {
        throw failure;
      },
    };

    await assert.rejects(
      getEligibleBooking(bookingId, administrator, { db }),
      (error) => error === failure,
    );
  });

  test('performs one read-only lookup for an eligible garage booking', async () => {
    let queryCount = 0;

    const db = {
      query: async (text, values) => {
        queryCount += 1;

        assert.match(text, /^\s*SELECT\b/i);
        assert.deepEqual(values, [bookingId]);

        return {
          rows: [createBooking('CONFIRMED')],
        };
      },
    };

    await getEligibleBooking(bookingId, administrator, { db });

    assert.equal(queryCount, 1);
  });
});
