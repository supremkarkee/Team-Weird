import { test } from 'node:test';
import assert from 'node:assert/strict';
import * as bookings from '../index.js';

const VEHICLE_ID = '6f1d1c1e-2b7a-4c55-9a1e-1b2c3d4e5f60';

test('publishes only the agreed interface (no guessed exports)', () => {
    assert.deepEqual(Object.keys(bookings).sort(), ['hasActiveBookingForVehicle']);
});

test('T-93 Done when: hasActiveBookingForVehicle can be called with { db } and resolves to false', async () => {
    const db = { query: async () => ({ rows: [] }) };
    const result = bookings.hasActiveBookingForVehicle(VEHICLE_ID, { db });
    assert.ok(result instanceof Promise);
    assert.equal(await result, false);
});

test('works without options, as an optional db allows', async () => {
    assert.equal(await bookings.hasActiveBookingForVehicle(VEHICLE_ID), false);
});

test('refuses a missing or non-string vehicle ID', async () => {
    for (const bad of [undefined, null, '', '   ', 42, {}]) {
        await assert.rejects(bookings.hasActiveBookingForVehicle(bad), TypeError);
    }
});