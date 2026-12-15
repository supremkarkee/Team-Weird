import { test } from 'node:test';
import assert from 'node:assert/strict';
import * as bookings from '../index.js';

const VEHICLE_ID = '6f1d1c1e-2b7a-4c55-9a1e-1b2c3d4e5f60';

test('T-22.1 publishes the ten booking interfaces, replacing the single T-93 export', () => {
  assert.deepEqual(
    Object.keys(bookings).sort(),
    [
      'find',
      'get',
      'reassign',
      'reschedule',
      'cancelAsAdmin',
      'markNoShow',
      'flagForReassignment',
      'hasActiveBookingForVehicle',
      'hasActiveBookingsAffecting',
      'customerBlockers',
    ].sort(),
  );
});

test('T-22.1 replaces the T-93 false result with an explicit rejection and no database work', async () => {
  let queries = 0;
  const db = {
    async query() {
      queries += 1;
      return { rows: [] };
    },
  };
  const result = bookings.hasActiveBookingForVehicle(VEHICLE_ID, { db });
  assert.ok(result instanceof Promise);
  await assert.rejects(result, { code: 'ERR_NOT_IMPLEMENTED' });
  assert.equal(queries, 0);
});

test('T-22.1 requires transaction options rather than assuming a safe archive result', async () => {
  await assert.rejects(bookings.hasActiveBookingForVehicle(VEHICLE_ID), TypeError);
});

test('refuses a missing or non-string vehicle ID', async () => {
  for (const bad of [undefined, null, '', '   ', 42, {}]) {
    await assert.rejects(bookings.hasActiveBookingForVehicle(bad, { db: {} }), TypeError);
  }
});
