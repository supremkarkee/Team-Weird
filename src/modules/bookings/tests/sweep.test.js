import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createBookingSweep } from '../sweep-service.js';
import { ConflictError } from '../../../shared/errors.js';
import { runInTransaction } from '../../../shared/transaction-context.js';
import * as repo from '../sweep-repository.js';

const instant = new Date('2040-06-01T12:00:00.000Z');
const holdId = '00000000-0000-4000-8000-000000000065';
const flagId = '00000000-0000-4000-8000-000000000066';

function fixture({ pending = false, changed = true, depositError } = {}) {
  const calls = [];
  const events = [];
  const db = {};
  const repository = {
    async lockDueBookings(cutoff, client) {
      assert.equal(client, db);
      assert.equal(cutoff, instant);
      calls.push('locked');
      return [
        { id: holdId, status: 'PENDING_PAYMENT' },
        { id: flagId, status: 'REASSIGNMENT_REQUIRED' },
      ];
    },
    async expireLapsedHold(id, cutoff, client) {
      assert.equal(id, holdId);
      assert.equal(cutoff, instant);
      assert.equal(client, db);
      calls.push('expired');
      return changed;
    },
    async markUnresolved(id, cutoff, client) {
      assert.equal(id, flagId);
      assert.equal(cutoff, instant);
      assert.equal(client, db);
      calls.push('unresolved');
      return changed;
    },
  };
  let clockReads = 0;
  const sweep = createBookingSweep({
    withTransaction: (fn) => fn(db),
    clock: async (client) => {
      assert.equal(client, db);
      clockReads += 1;
      return instant;
    },
    recordAudit: async (event, client) => {
      assert.equal(client, db);
      events.push(event);
    },
    getDepositState: async (id, { db: client }) => {
      assert.equal(id, holdId);
      assert.equal(client, db);
      assert.equal(calls[0], 'locked');
      calls.push('deposit read');
      if (depositError) throw depositError;
      return { status: pending ? 'PENDING' : 'NONE' };
    },
    repo: repository,
  });
  return { sweep, calls, events, clockReads: () => clockReads };
}

test('T-65.4 / F/C-6.1: both transitions use one controllable clock and SYSTEM audit events', async () => {
  const f = fixture();
  assert.deepEqual(await f.sweep(), { expired: 1, unresolved: 1, skippedPayments: 0 });
  assert.equal(f.clockReads(), 1);
  assert.deepEqual(f.calls, ['locked', 'deposit read', 'expired', 'unresolved']);
  assert.deepEqual(
    f.events.map((e) => [e.action, e.fromState, e.toState]),
    [
      ['BOOKING_EXPIRED', 'PENDING_PAYMENT', 'EXPIRED'],
      ['BOOKING_UNRESOLVED', 'REASSIGNMENT_REQUIRED', 'UNRESOLVED'],
    ],
  );
  for (const event of f.events) {
    assert.equal(event.actorType, 'SYSTEM');
    assert.equal(event.actorUserId, undefined);
    assert.equal(event.actorRoleSnapshot, undefined);
  }
});

test('T-65.4 / BR-20: check payment after the booking lock and skip only that hold', async () => {
  const f = fixture({ pending: true });
  assert.deepEqual(await f.sweep(), { expired: 0, unresolved: 1, skippedPayments: 1 });
  assert.deepEqual(f.calls, ['locked', 'deposit read', 'unresolved']);
  assert.deepEqual(
    f.events.map((e) => e.entityId),
    [flagId],
  );
});

test('T-65.4: a refused guarded transition rejects instead of reporting success', async () => {
  const f = fixture({ changed: false });
  await assert.rejects(f.sweep(), ConflictError);
  assert.equal(f.events.length, 1);
  assert.equal(f.events[0].action, 'TRANSITION_CONFLICT');
  assert.equal(f.events[0].entityId, holdId);
});

test('T-65.4 / BR-45: production defaults to the database clock query', async () => {
  const calls = [];
  const db = {
    async query(sql, values) {
      calls.push({ sql, values });
      if (sql === 'SELECT now() AS instant') return { rows: [{ instant }] };
      return { rows: [] };
    },
  };
  const sweep = createBookingSweep({
    withTransaction: (fn) => fn(db),
    recordAudit: async () => {},
  });
  assert.deepEqual(await sweep(), { expired: 0, unresolved: 0, skippedPayments: 0 });
  assert.equal(calls.length, 2);
  assert.match(calls[1].sql, /FOR UPDATE SKIP LOCKED/);
  assert.deepEqual(calls[1].values, [instant]);
});

test('T-65.4 [Sec]: a failed payment read aborts rather than treating it as no payment', async () => {
  const failure = new Error('Synthetic payment read failure');
  const f = fixture({ depositError: failure });
  await assert.rejects(f.sweep(), (error) => error === failure);
  assert.deepEqual(f.calls, ['locked', 'deposit read']);
  assert.deepEqual(f.events, []);
});

test('T-65.4: an invalid clock fails before reading or modifying bookings', async () => {
  const sweep = createBookingSweep({
    withTransaction: (fn) => fn({}),
    clock: async () => new Date('invalid'),
    recordAudit: async () => assert.fail('No audit expected'),
    repo: { lockDueBookings: async () => assert.fail('No query expected') },
  });
  await assert.rejects(sweep(), TypeError);
});

test('T-65.4: callers cannot nest the sweep inside an existing shared transaction', async () => {
  const f = fixture();
  await runInTransaction(() => assert.rejects(f.sweep(), TypeError));
  assert.deepEqual(f.calls, []);
});

test('T-65.4 [Sec]: repository binds IDs and cutoffs and projects no private data', async () => {
  const seen = [];
  const db = {
    async query(sql, values) {
      seen.push({ sql, values });
      return {
        rows: [
          {
            id: holdId,
            status: 'PENDING_PAYMENT',
            pending: true,
            customer_email: 'SYNTHETIC_PRIVATE',
            gateway_payment_token_encrypted: 'SYNTHETIC_TOKEN',
          },
        ],
        rowCount: 1,
      };
    },
  };
  assert.deepEqual(await repo.lockDueBookings(instant, db), [
    { id: holdId, status: 'PENDING_PAYMENT' },
  ]);
  assert.equal(await repo.expireLapsedHold(holdId, instant, db), true);
  assert.equal(await repo.markUnresolved(flagId, instant, db), true);
  assert.deepEqual(
    seen.map((call) => call.values),
    [[instant], [holdId, instant], [flagId, instant]],
  );
  assert.match(seen[1].sql, /expires_at = NULL/);
  assert.match(seen[1].sql, /status = 'PENDING_PAYMENT'/);
});
