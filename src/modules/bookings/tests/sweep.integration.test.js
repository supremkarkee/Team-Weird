// T-65.4: real transactions and constraints in an empty, isolated garage_test schema.
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { after, beforeEach, test } from 'node:test';
import { createOwnSchema } from './helpers/own-schema.js';
import { createBookingSweep } from '../sweep-service.js';

const tables = ['booking', 'payment_transaction', 'invoice', 'audit_event'];
const own = await createOwnSchema('t654_sweep', tables);
const { pool, withTransaction } = await import('../../../shared/db.js');
const { record } = await import('../../../shared/audit.js');
const sweepRepo = await import('../sweep-repository.js');
const instant = new Date('2040-06-01T12:00:00.000Z');
let clock;
let nextBay;
const sweep = createBookingSweep({
  withTransaction,
  recordAudit: record,
  clock: async () => clock,
});

after(async () => {
  await pool.end();
  await own.drop();
});
beforeEach(async () => {
  await pool.query('TRUNCATE booking, payment_transaction, invoice, audit_event');
  clock = new Date(instant);
  nextBay = 0;
});

async function booking({
  status = 'PENDING_PAYMENT',
  expiresAt,
  startAt,
  balanceStatus,
  technicianId = randomUUID(),
  bayNumber,
} = {}) {
  const id = randomUUID();
  const start = startAt ?? new Date(instant.getTime() - 60_000);
  const expiry =
    status === 'PENDING_PAYMENT' ? (expiresAt ?? new Date(instant.getTime() - 1)) : null;
  await pool.query(
    `INSERT INTO booking (id, created_by, admin_note, service_type_id,
       service_name_snapshot, duration_minutes_snapshot, price_pence_snapshot,
       deposit_pence, balance_pence, day, start_at, end_at, bay_number,
       technician_id, status, balance_status, expires_at)
     VALUES ($1,$2,'Synthetic sweep fixture',$3,'Synthetic service',60,6000,600,5400,
       $4,$5,$5::timestamptz + interval '1 hour',$6,$7,$8,$9,$10)`,
    [
      id,
      randomUUID(),
      randomUUID(),
      start.toISOString().slice(0, 10),
      start,
      bayNumber ?? ++nextBay,
      technicianId,
      status,
      balanceStatus ?? (status === 'PENDING_PAYMENT' ? 'AWAITING_DEPOSIT' : 'DEPOSIT_PAID'),
      expiry,
    ],
  );
  return id;
}

async function payment(bookingId, { type = 'DEPOSIT', status = 'PENDING', refundsId = null } = {}) {
  const id = randomUUID();
  await pool.query(
    `INSERT INTO payment_transaction (id, booking_id, type, status, amount_pence,
       idempotency_key, refunds_transaction_id) VALUES ($1,$2,$3,$4,600,$5,$6)`,
    [id, bookingId, type, status, `${bookingId}:${type}`, refundsId],
  );
  return id;
}

async function state(id) {
  return (
    await pool.query(
      'SELECT status, balance_status, expires_at, bay_number, technician_id FROM booking WHERE id = $1',
      [id],
    )
  ).rows[0];
}

async function events() {
  return (
    await pool.query(
      'SELECT actor_type, actor_user_id, actor_role_snapshot, action, entity_id, from_state, to_state FROM audit_event ORDER BY action, entity_id',
    )
  ).rows;
}

test('T-65.4 / BR-20 / TR-03: expire a lapsed hold and atomically write SYSTEM audit', async () => {
  const id = await booking();
  assert.deepEqual(await sweep(), { expired: 1, unresolved: 0, skippedPayments: 0 });
  assert.equal((await state(id)).status, 'EXPIRED');
  assert.equal((await state(id)).expires_at, null, 'ERD: expires_at belongs only to a hold');
  assert.equal((await state(id)).balance_status, 'AWAITING_DEPOSIT');
  assert.deepEqual(await events(), [
    {
      actor_type: 'SYSTEM',
      actor_user_id: null,
      actor_role_snapshot: null,
      action: 'BOOKING_EXPIRED',
      entity_id: id,
      from_state: 'PENDING_PAYMENT',
      to_state: 'EXPIRED',
    },
  ]);
});

test('T-65.4 / BR-36 / TR-11: an overdue flag becomes UNRESOLVED without a refund or balance change', async () => {
  const id = await booking({ status: 'REASSIGNMENT_REQUIRED' });
  await payment(id, { status: 'SUCCEEDED' });
  const before = (await pool.query('SELECT * FROM payment_transaction')).rows;
  assert.deepEqual(await sweep(), { expired: 0, unresolved: 1, skippedPayments: 0 });
  assert.equal((await state(id)).status, 'UNRESOLVED');
  assert.equal((await state(id)).balance_status, 'DEPOSIT_PAID');
  assert.deepEqual((await pool.query('SELECT * FROM payment_transaction')).rows, before);
  assert.deepEqual(await events(), [
    {
      actor_type: 'SYSTEM',
      actor_user_id: null,
      actor_role_snapshot: null,
      action: 'BOOKING_UNRESOLVED',
      entity_id: id,
      from_state: 'REASSIGNMENT_REQUIRED',
      to_state: 'UNRESOLVED',
    },
  ]);
});

test('T-65.4: advancing the controllable clock across both exact boundaries makes them due', async () => {
  const hold = await booking({ expiresAt: instant });
  const flag = await booking({ status: 'REASSIGNMENT_REQUIRED', startAt: instant });
  assert.deepEqual(await sweep(), { expired: 0, unresolved: 0, skippedPayments: 0 });
  clock = new Date(instant.getTime() + 1);
  assert.deepEqual(await sweep(), { expired: 1, unresolved: 1, skippedPayments: 0 });
  assert.equal((await state(hold)).status, 'EXPIRED');
  assert.equal((await state(flag)).status, 'UNRESOLVED');
});

test('T-65.4 / F/C-6.1: keep PENDING deposits for reconciliation regardless of their age', async () => {
  const id = await booking();
  const deposit = await payment(id);
  await pool.query(
    "UPDATE payment_transaction SET created_at = now() - interval '1 day' WHERE id = $1",
    [deposit],
  );
  assert.deepEqual(await sweep(), { expired: 0, unresolved: 0, skippedPayments: 1 });
  assert.equal((await state(id)).status, 'PENDING_PAYMENT');
  assert.deepEqual(await events(), []);
  await pool.query("UPDATE payment_transaction SET status = 'FAILED' WHERE id = $1", [deposit]);
  assert.equal((await sweep()).expired, 1);
});

test('T-65.4: failed or succeeded deposits and other PENDING transaction types do not block expiry', async () => {
  const failed = await booking();
  const succeeded = await booking();
  const balance = await booking();
  const refunded = await booking();
  await payment(failed, { status: 'FAILED' });
  await payment(succeeded, { status: 'SUCCEEDED' });
  await payment(balance, { type: 'BALANCE' });
  const original = await payment(refunded, { status: 'SUCCEEDED' });
  await payment(refunded, { type: 'DEPOSIT_REFUND', refundsId: original });
  assert.deepEqual(await sweep(), { expired: 4, unresolved: 0, skippedPayments: 0 });
});

test('T-65.4: future holds, future flags and all unrelated booking states remain unchanged', async () => {
  const ids = [
    await booking({ expiresAt: new Date(instant.getTime() + 1) }),
    await booking({ status: 'REASSIGNMENT_REQUIRED', startAt: new Date(instant.getTime() + 1) }),
  ];
  for (const status of [
    'CONFIRMED',
    'COMPLETED',
    'NO_SHOW',
    'CUSTOMER_CANCELLED',
    'CANCELLED_ADMIN',
    'EXPIRED',
    'UNRESOLVED',
  ]) {
    ids.push(await booking({ status }));
  }
  const before = await Promise.all(ids.map(state));
  assert.deepEqual(await sweep(), { expired: 0, unresolved: 0, skippedPayments: 0 });
  assert.deepEqual(await Promise.all(ids.map(state)), before);
  assert.deepEqual(await events(), []);
});

test('T-65.4: repeated ticks never repeat a transition or audit event', async () => {
  await booking();
  await booking({ status: 'REASSIGNMENT_REQUIRED' });
  assert.deepEqual(await sweep(), { expired: 1, unresolved: 1, skippedPayments: 0 });
  assert.deepEqual(await sweep(), { expired: 0, unresolved: 0, skippedPayments: 0 });
  assert.equal((await events()).length, 2);
});

test('T-65.4 / BR-44: audit failure rolls back both transitions and all events', async () => {
  const hold = await booking();
  const flag = await booking({ status: 'REASSIGNMENT_REQUIRED' });
  let written = 0;
  const failingSweep = createBookingSweep({
    withTransaction,
    clock: async () => clock,
    recordAudit: async (event, db) => {
      await record(event, db);
      written += 1;
      if (written === 2) throw new Error('Synthetic audit failure');
    },
  });
  await assert.rejects(failingSweep(), /Synthetic audit failure/);
  assert.equal((await state(hold)).status, 'PENDING_PAYMENT');
  assert.equal((await state(flag)).status, 'REASSIGNMENT_REQUIRED');
  assert.deepEqual(await events(), []);
});

test('T-65.4: concurrent sweep workers produce one transition and audit per booking', async () => {
  const hold = await booking();
  const flag = await booking({ status: 'REASSIGNMENT_REQUIRED' });
  const results = await Promise.all([sweep(), sweep()]);
  assert.equal(
    results.reduce((sum, result) => sum + result.expired, 0),
    1,
  );
  assert.equal(
    results.reduce((sum, result) => sum + result.unresolved, 0),
    1,
  );
  const audit = await events();
  assert.equal(audit.filter((event) => event.entity_id === hold).length, 1);
  assert.equal(audit.filter((event) => event.entity_id === flag).length, 1);
});

test('T-65.4: a guarded conflict is audited after rollback without changing the booking', async () => {
  const id = await booking();
  const conflictingSweep = createBookingSweep({
    withTransaction,
    recordAudit: record,
    clock: async () => clock,
    repo: { ...sweepRepo, expireLapsedHold: async () => false },
  });
  await assert.rejects(conflictingSweep(), (error) => error.status === 409);
  assert.equal((await state(id)).status, 'PENDING_PAYMENT');
  const logged = await events();
  assert.equal(logged.length, 1);
  assert.equal(logged[0].action, 'TRANSITION_CONFLICT');
  assert.equal(logged[0].actor_type, 'SYSTEM');
});

test('T-65.4: a payment holding the booking lock is skipped, then its committed PENDING deposit is protected', async () => {
  const id = await booking();
  const paying = await pool.connect();
  try {
    await paying.query('BEGIN');
    await paying.query('SELECT id FROM booking WHERE id = $1 FOR UPDATE', [id]);
    await paying.query(
      `INSERT INTO payment_transaction (booking_id, type, status, amount_pence, idempotency_key)
      VALUES ($1,'DEPOSIT','PENDING',600,$2)`,
      [id, `${id}:DEPOSIT`],
    );
    assert.deepEqual(await sweep(), { expired: 0, unresolved: 0, skippedPayments: 0 });
    await paying.query('COMMIT');
    assert.deepEqual(await sweep(), { expired: 0, unresolved: 0, skippedPayments: 1 });
    assert.equal((await state(id)).status, 'PENDING_PAYMENT');
    assert.deepEqual(await events(), []);
  } finally {
    await paying.query('ROLLBACK');
    paying.release();
  }
});

test('T-65.4 / TR-11: unresolved releases exclusion-constraint capacity but preserves history IDs', async () => {
  const technicianId = randomUUID();
  const flag = await booking({ status: 'REASSIGNMENT_REQUIRED', bayNumber: 1, technicianId });
  await sweep();
  const saved = await state(flag);
  assert.equal(saved.bay_number, 1);
  assert.equal(saved.technician_id, technicianId);
  const replacement = await booking({ status: 'CONFIRMED', bayNumber: 1, technicianId });
  assert.equal((await state(replacement)).status, 'CONFIRMED');
});

test('T-65.4 / BR-45: the production clock expires a hold relative to database now', async () => {
  const current = (await pool.query('SELECT now() AS instant')).rows[0].instant;
  const id = await booking({ expiresAt: new Date(current.getTime() - 1) });
  const productionSweep = createBookingSweep({ withTransaction, recordAudit: record });
  assert.equal((await productionSweep()).expired, 1);
  assert.equal((await state(id)).status, 'EXPIRED');
});
