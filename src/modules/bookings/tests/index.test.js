import { test } from 'node:test';
import assert from 'node:assert/strict';
import * as bookings from '../index.js';

const VEHICLE_ID = '6f1d1c1e-2b7a-4c55-9a1e-1b2c3d4e5f60';

test('T-22.1 / T-65.4: publishes the booking interfaces and scheduled sweep', () => {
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
      'runScheduledSweep',
      'reconcilePayments',
      'listUpcoming',
    ].sort(),
  );
});

test('T-22.1 / BR-43: the guard uses the caller connection and returns a boolean', async () => {
  for (const found of [false, true]) {
    const calls = [];
    const db = {
      async query(text, values) {
        calls.push({ text, values });
        return { rows: [{ found }] };
      },
    };
    assert.equal(await bookings.hasActiveBookingForVehicle(VEHICLE_ID, { db }), found);
    assert.equal(calls.length, 1);
    assert.deepEqual(calls[0].values, [VEHICLE_ID]);
    assert.match(calls[0].text, /b\.vehicle_id = \$1/);
    assert.equal(calls[0].text.includes(VEHICLE_ID), false);
  }
});

test('T-22.1 / BR-43: database failures propagate instead of allowing an archive', async () => {
  const failure = new Error('Synthetic database failure');
  const db = {
    async query() {
      throw failure;
    },
  };
  await assert.rejects(
    bookings.hasActiveBookingForVehicle(VEHICLE_ID, { db }),
    (error) => error === failure,
  );
});

test('T-22.1 requires transaction options rather than assuming a safe archive result', async () => {
  await assert.rejects(bookings.hasActiveBookingForVehicle(VEHICLE_ID), TypeError);
});

test('refuses a missing or non-string vehicle ID', async () => {
  for (const bad of [undefined, null, '', '   ', 42, {}]) {
    await assert.rejects(bookings.hasActiveBookingForVehicle(bad, { db: {} }), TypeError);
  }
});
