import { test } from 'node:test';
import assert from 'node:assert/strict';
import { ZodError } from 'zod';
import { record } from '../src/shared/audit.js';

// Simulated database for unit testing.
function createMockDb() {
  const calls = [];

  return {
    calls,
    query: async (sql, values) => {
      calls.push({ sql, values });
      return { rowCount: 1 };
    },
  };
}

// Fictional audit event for testing.
const validEvent = {
  actorType: 'USER',
  actorUserId: '00000000-0000-4000-8000-000000000001',
  actorRoleSnapshot: 'CUSTOMER',
  action: 'BOOKING_CONFIRMED',
  entityType: 'BOOKING',
  entityId: '00000000-0000-4000-8000-000000000002',
  fromState: 'HELD',
  toState: 'CONFIRMED',
  reason: 'Booking confirmed',
  requestId: '00000000-0000-4000-8000-000000000003',
};

test('T-12: records a valid audit event', async () => {
  const db = createMockDb();

  await record(validEvent, db);

  assert.equal(db.calls.length, 1);
  assert.match(db.calls[0].sql, /INSERT INTO audit_event/i);

  assert.deepEqual(db.calls[0].values, [
    validEvent.actorType,
    validEvent.actorUserId,
    validEvent.actorRoleSnapshot,
    validEvent.action,
    validEvent.entityType,
    validEvent.entityId,
    validEvent.fromState,
    validEvent.toState,
    validEvent.reason,
    validEvent.requestId,
  ]);
});

test('T-12: rejects an unknown audit action', async () => {
  const db = createMockDb();

  await assert.rejects(record({ ...validEvent, action: 'INVALID_ACTION' }, db), ZodError);

  assert.equal(db.calls.length, 0);
});

test('T-12: rejects an unknown entity type', async () => {
  const db = createMockDb();

  await assert.rejects(record({ ...validEvent, entityType: 'INVALID_ENTITY' }, db), ZodError);

  assert.equal(db.calls.length, 0);
});

test('T-12: rejects an invalid actor type', async () => {
  const db = createMockDb();

  await assert.rejects(record({ ...validEvent, actorType: 'INVALID_ACTOR' }, db), ZodError);

  assert.equal(db.calls.length, 0);
});

test('T-12: accepts system-generated audit events', async () => {
  const db = createMockDb();

  await record(
    {
      actorType: 'SYSTEM',
      action: 'BOOKING_EXPIRED',
      entityType: 'BOOKING',
      entityId: validEvent.entityId,
    },
    db,
  );

  assert.equal(db.calls.length, 1);
  assert.equal(db.calls[0].values[0], 'SYSTEM');
  assert.equal(db.calls[0].values[1], null);
  assert.equal(db.calls[0].values[2], null);
});

test('T-12: uses parameterised SQL queries', async () => {
  const db = createMockDb();

  await record(validEvent, db);

  const { sql, values } = db.calls[0];

  assert.match(sql, /\$1\b/);
  assert.match(sql, /\$10\b/);
  assert.equal(values.length, 10);
  assert.equal(sql.includes(validEvent.reason), false);
  assert.equal(values.includes(validEvent.reason), true);
});

test('T-12: excludes unexpected sensitive fields', async () => {
  const db = createMockDb();

  await record(
    {
      ...validEvent,
      password: 'fictional-password',
      sessionToken: 'fictional-session-token',
      recoveryCode: 'fictional-recovery-code',
    },
    db,
  );

  const stored = JSON.stringify(db.calls[0]);

  assert.equal(stored.includes('fictional-password'), false);
  assert.equal(stored.includes('fictional-session-token'), false);
  assert.equal(stored.includes('fictional-recovery-code'), false);
});

test('T-12: rejects invalid UUID values', async () => {
  const db = createMockDb();

  await assert.rejects(record({ ...validEvent, entityId: 'invalid-uuid' }, db), ZodError);

  assert.equal(db.calls.length, 0);
});

test('T-12: rejects an invalid database interface', async () => {
  await assert.rejects(record(validEvent, {}), /Audit logger requires a database query interface/);
});

test('T-12: propagates database failures', async () => {
  const db = {
    query: async () => {
      throw new Error('Database unavailable');
    },
  };

  await assert.rejects(record(validEvent, db), /Database unavailable/);
});
