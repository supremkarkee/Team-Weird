import { test } from 'node:test';
import assert from 'node:assert/strict';
import { ZodError } from 'zod';
import { MAX_DETAILS_BYTES, record } from '../src/shared/audit.js';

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
    null, // no details given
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
  assert.match(sql, /\$11\b/);
  assert.equal(values.length, 11);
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

// Fictional settings change for testing details (ERD Section 7).
const settingsEvent = {
  actorType: 'USER',
  actorUserId: validEvent.actorUserId,
  actorRoleSnapshot: 'GARAGE_ADMIN',
  action: 'CONFIG_CHANGED',
  entityType: 'GARAGE_CONFIG',
};

test('ERD 7: stores changed fields in details as JSON text', async () => {
  const db = createMockDb();
  const details = { depositPercent: { from: 10, to: 15 }, note: 'Agreed', active: true };

  await record({ ...settingsEvent, details }, db);

  const { sql, values } = db.calls[0];
  assert.match(sql, /request_id, details\)/);
  assert.equal(values[10], JSON.stringify(details));
});

test('ERD 7: refuses details that are not plain values or from/to pairs', async () => {
  const db = createMockDb();
  const invalid = [
    'text',
    ['list'],
    { body: { email: 'a@example.test', password: 'fictional-password' } },
    { price: { from: 1, to: 2, token: 'fictional-token' } },
    { price: { from: { nested: 1 }, to: 2 } },
    { price: Number.NaN },
  ];

  for (const details of invalid) {
    await assert.rejects(record({ ...settingsEvent, details }, db), ZodError);
  }

  assert.equal(db.calls.length, 0);
});

test('ERD 7: accepts details at the size cap and refuses one byte more', async () => {
  const db = createMockDb();
  const room = MAX_DETAILS_BYTES - JSON.stringify({ note: '' }).length;

  await record({ ...settingsEvent, details: { note: 'a'.repeat(room) } }, db);
  await assert.rejects(
    record({ ...settingsEvent, details: { note: 'a'.repeat(room + 1) } }, db),
    ZodError,
  );
  // The cap counts bytes, not characters: each pound sign is two bytes.
  await assert.rejects(
    record({ ...settingsEvent, details: { note: '£'.repeat(room - 1) } }, db),
    ZodError,
  );

  assert.equal(db.calls.length, 1);
});
