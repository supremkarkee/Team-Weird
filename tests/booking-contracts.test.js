import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { test } from 'node:test';
import * as bookings from '../src/modules/bookings/index.js';
import { purgeTokensForCustomer } from '../src/modules/payments/index.js';

const actor = Object.freeze({
  id: '00000000-0000-4000-8000-000000000001',
  role: 'GARAGE_ADMIN',
});
const id = '00000000-0000-4000-8000-000000000002';

test('T-22.1: every published function imports without app configuration or dependencies', () => {
  const bookingUrl = new URL('../src/modules/bookings/index.js', import.meta.url).href;
  const paymentUrl = new URL('../src/modules/payments/index.js', import.meta.url).href;
  const script = `
    import {
      find, get, reassign, reschedule, cancelAsAdmin, markNoShow,
      flagForReassignment, hasActiveBookingForVehicle,
      hasActiveBookingsAffecting, customerBlockers,
    } from ${JSON.stringify(bookingUrl)};
    import { purgeTokensForCustomer } from ${JSON.stringify(paymentUrl)};
    for (const fn of [
      find, get, reassign, reschedule, cancelAsAdmin, markNoShow,
      flagForReassignment, hasActiveBookingForVehicle,
      hasActiveBookingsAffecting, customerBlockers, purgeTokensForCustomer,
    ]) {
      if (typeof fn !== 'function') throw new Error('Missing public function');
    }
  `;
  const child = spawnSync(process.execPath, ['--input-type=module', '-e', script], {
    env: {},
    encoding: 'utf8',
    timeout: 10000,
  });
  assert.ifError(child.error);
  assert.equal(child.status, 0, child.stderr);
  assert.equal(child.stdout, '');
  assert.equal(child.stderr, '');
});

// Calling an unbuilt guard must never look like an empty search, no blockers,
// a successful mutation or a successful token purge. No SQL may run in a stub.
const cases = [
  ['bookings.find', (options) => bookings.find({}, actor, options)],
  ['bookings.get', (options) => bookings.get(id, actor, options)],
  ['bookings.reassign', () => bookings.reassign(id, { technicianId: id, reason: 'test' }, actor)],
  [
    'bookings.reschedule',
    () =>
      bookings.reschedule(
        id,
        { startAt: '2027-01-04T09:00:00Z', technicianId: id, reason: 'test' },
        actor,
      ),
  ],
  [
    'bookings.cancelAsAdmin',
    () => bookings.cancelAsAdmin(id, { refundPercent: 100, reason: 'test' }, actor),
  ],
  ['bookings.markNoShow', () => bookings.markNoShow(id, actor)],
  [
    'bookings.flagForReassignment',
    () =>
      bookings.flagForReassignment(
        id,
        { startAt: '2027-01-04T09:00:00Z', endAt: '2027-01-04T10:00:00Z' },
        actor,
      ),
  ],
  [
    'bookings.flagForReassignment (disable/re-role)',
    () => bookings.flagForReassignment(id, undefined, { ...actor, role: 'TECH_ADMIN' }),
  ],
  [
    'bookings.hasActiveBookingForVehicle',
    (options) => bookings.hasActiveBookingForVehicle(id, options),
  ],
  [
    'bookings.hasActiveBookingsAffecting (day)',
    (options) => bookings.hasActiveBookingsAffecting({ day: '2027-01-04' }, options),
  ],
  [
    'bookings.hasActiveBookingsAffecting (bay)',
    (options) => bookings.hasActiveBookingsAffecting({ bayNumber: 1 }, options),
  ],
  [
    'bookings.hasActiveBookingsAffecting (hours)',
    (options) =>
      bookings.hasActiveBookingsAffecting({ openingTime: '10:00', closingTime: '16:00' }, options),
  ],
  ['bookings.customerBlockers', (options) => bookings.customerBlockers(id, options)],
  ['payments.purgeTokensForCustomer', (options) => purgeTokensForCustomer(id, options)],
];

for (const [name, invoke] of cases) {
  test(`T-22.1: ${name} rejects explicitly without database work`, async () => {
    let queries = 0;
    const options = Object.freeze({
      db: Object.freeze({
        query() {
          queries += 1;
          throw new Error('A contract stub must not query the database');
        },
      }),
    });
    const result = invoke(options);
    assert.ok(result instanceof Promise);
    await assert.rejects(result, (error) => {
      assert.equal(error.code, 'ERR_NOT_IMPLEMENTED');
      assert.equal(error.message, `${name.split(' ')[0]} is not implemented (T-22.1).`);
      return true;
    });
    assert.equal(queries, 0);
  });
}

test('T-22.1 / BR-43: agreed vehicle guard rejection aborts an archive transaction', async () => {
  const events = [];
  const db = { query: async () => events.push('query') };
  // Model the caller's transaction boundary without loading the real pool.
  async function archive() {
    events.push('begin');
    try {
      const blocked = await bookings.hasActiveBookingForVehicle(id, { db });
      if (!blocked) events.push('archive');
      events.push('commit');
    } catch (error) {
      events.push('rollback');
      throw error;
    }
  }
  await assert.rejects(archive(), { code: 'ERR_NOT_IMPLEMENTED' });
  assert.deepEqual(events, ['begin', 'rollback']);
});
