// T-57.3 / #95: real PostgreSQL transactions; synthetic gateway and customer data only.
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { after, beforeEach, test } from 'node:test';
import { createOwnSchema } from './helpers/own-schema.js';
import { ensureGarageConfig } from '../../../../tests/helpers/garage-config.js';

const tables = [
  'app_user',
  'customer_profile',
  'staff_profile',
  'session',
  'security_event',
  'garage_config',
  'vehicle',
  'booking',
  'service_record',
  'payment_transaction',
  'invoice',
  'audit_event',
];
const own = await createOwnSchema('t573_completion', tables, {
  sequences: ['invoice_number_seq', 'credit_note_number_seq'],
});
const { pool, withTransaction } = await import('../../../shared/db.js');
const { isInTransaction } = await import('../../../shared/transaction-context.js');
const { ConflictError, ForbiddenError, ValidationError } =
  await import('../../../shared/errors.js');
const { completeTechnicianJob, getJobCompletion } = await import('../completion-service.js');
const completionRepo = await import('../completion-repository.js');
const { customerBlockers } = await import('../index.js');
const payments = await import('../../payments/index.js');
const { createTokenCrypto } = await import('../../payments/crypto.js');
const { GatewayError } = await import('../../payments/gateway-client.js');

const technician = { id: randomUUID(), role: 'TECHNICIAN' };
const otherTechnician = { id: randomUUID(), role: 'TECHNICIAN' };
const customer = { id: randomUUID(), role: 'CUSTOMER' };
const admin = { id: randomUUID(), role: 'GARAGE_ADMIN' };
const techAdmin = { id: randomUUID(), role: 'TECH_ADMIN' };
const superAdmin = { id: randomUUID(), role: 'SUPER_ADMIN' };
const tokenCrypto = createTokenCrypto({ tokenEncryptionKey: '57'.repeat(32) });
const token = 'tok_t57_synthetic_original_card';
const input = { workNotes: 'Synthetic service completed', mileageAtService: '12000' };
let vehicleId;

after(async () => {
  await pool.end();
  await own.drop();
});
beforeEach(async () => {
  await pool.query(`TRUNCATE ${tables.join(', ')}`);
  await ensureGarageConfig(pool.query.bind(pool));
  for (const user of [technician, otherTechnician, customer, admin, techAdmin, superAdmin]) {
    await pool.query(
      "INSERT INTO app_user (id,email,role,status,email_verified_at) VALUES ($1,$2,$3,'ACTIVE',now())",
      [user.id, `${user.id}@test.invalid`, user.role],
    );
  }
  for (const user of [technician, otherTechnician]) {
    await pool.query('INSERT INTO staff_profile (user_id,full_name) VALUES ($1,$2)', [
      user.id,
      'Synthetic technician',
    ]);
  }
  await pool.query(
    `INSERT INTO customer_profile (user_id,full_name,phone_number,billing_address)
    VALUES ($1,'Synthetic customer','+447700900123','Synthetic billing address')`,
    [customer.id],
  );
  vehicleId = randomUUID();
  await pool.query(
    `INSERT INTO vehicle (id,owner_id,registration_number,make,model,
      manufacture_year,fuel_type,last_known_mileage)
    VALUES ($1,$2,'EX57ABC','Synthetic','EV',2024,'ELECTRIC',10000)`,
    [vehicleId, customer.id],
  );
});

async function booking({
  startMinutes = -60,
  status = 'CONFIRMED',
  adminBooking = false,
  assignedTo = technician.id,
} = {}) {
  const id = randomUUID();
  await pool.query(
    `WITH slot AS (SELECT now() + make_interval(mins => $7::int) AS start_at)
    INSERT INTO booking (id,customer_id,vehicle_id,created_by,admin_note,service_type_id,
      service_name_snapshot,duration_minutes_snapshot,price_pence_snapshot,deposit_pence,
      balance_pence,registration_snapshot,day,start_at,end_at,bay_number,technician_id,status,balance_status)
    SELECT $1,$2,$3,$4,$5,$6,'Synthetic service',60,6000,600,5400,$8,
      (start_at AT TIME ZONE 'Europe/London')::date,start_at,start_at + interval '1 hour',1,$9,$10,'DEPOSIT_PAID'
    FROM slot`,
    [
      id,
      adminBooking ? null : customer.id,
      adminBooking ? null : vehicleId,
      adminBooking ? admin.id : customer.id,
      adminBooking ? 'Synthetic customer; EX57ABC; Synthetic EV; fuel ELECTRIC' : null,
      randomUUID(),
      startMinutes,
      adminBooking ? null : 'EX57ABC',
      assignedTo,
      status,
    ],
  );
  const encrypted = tokenCrypto.encryptToken(token);
  const depositId = randomUUID();
  await pool.query(
    `INSERT INTO payment_transaction (id,booking_id,type,status,amount_pence,
      idempotency_key,gateway_tx_ref,gateway_payment_token_encrypted,completed_at)
    VALUES ($1,$2,'DEPOSIT','SUCCEEDED',600,$3,$4,$5,now())`,
    [depositId, id, `${id}:DEPOSIT`, `ch_dep_${id.slice(0, 8)}`, encrypted],
  );
  await pool.query(
    `INSERT INTO invoice (invoice_number,document_type,transaction_id,booking_id,
      customer_name_snapshot,billing_address_snapshot,registration_snapshot,service_name_snapshot,amount_pence)
    VALUES ('INV-' || lpad(nextval('invoice_number_seq')::text,6,'0'),'INVOICE',$1,$2,
      'PRIVATE_BILLING_NAME','PRIVATE_BILLING_ADDRESS',$3,'Synthetic service',600)`,
    [depositId, id, adminBooking ? null : 'EX57ABC'],
  );
  return { id, depositId, encrypted };
}

function gateway(answer = 'success', inspectCommitted) {
  const calls = [];
  return {
    calls,
    async charge(value) {
      assert.equal(isInTransaction(), false, 'BR-18: gateway calls must be outside transactions');
      calls.push(value);
      if (inspectCommitted) await inspectCommitted(value);
      if (answer instanceof Error) throw answer;
      if (answer === 'decline') return { status: 'FAILED', failureCode: 'card_declined' };
      return {
        status: 'SUCCEEDED',
        chargeRef: `ch_balance_${value.bookingId.slice(0, 8)}`,
        amountPence: value.amountPence,
      };
    },
  };
}
const options = (provider) => ({ paymentDeps: { gateway: provider, tokenCrypto } });
async function state(id) {
  const b = (await pool.query('SELECT status,balance_status FROM booking WHERE id = $1', [id]))
    .rows[0];
  const records = (await pool.query('SELECT * FROM service_record WHERE booking_id = $1', [id]))
    .rows;
  const transactions = (
    await pool.query(
      "SELECT id,status,amount_pence,last_error_code FROM payment_transaction WHERE booking_id = $1 AND type = 'BALANCE'",
      [id],
    )
  ).rows;
  const invoices = (
    await pool.query(
      `SELECT i.* FROM invoice i JOIN payment_transaction t ON t.id = i.transaction_id
    WHERE t.booking_id = $1 AND t.type = 'BALANCE'`,
      [id],
    )
  ).rows;
  return { booking: b, records, transactions, invoices };
}

test('US-BK-10 AC1 / BR-38: work and mileage are committed before one charge, then settled and invoiced', async () => {
  const { id } = await booking();
  const provider = gateway('success', async () => {
    const saved = await state(id);
    assert.equal(saved.booking.status, 'COMPLETED');
    assert.equal(saved.records.length, 1);
    assert.equal(saved.records[0].work_notes, input.workNotes);
    assert.equal(saved.records[0].mileage_at_service, 12000);
    assert.equal(saved.transactions[0].status, 'PENDING');
    assert.equal(saved.invoices.length, 0);
  });
  assert.deepEqual(await completeTechnicianJob(id, input, technician, options(provider)), {
    outcome: 'PAID',
  });
  assert.equal(provider.calls.length, 1);
  assert.equal(provider.calls[0].token, token);
  assert.equal(provider.calls[0].amountPence, 5400);
  const saved = await state(id);
  assert.equal(saved.booking.balance_status, 'SETTLED');
  assert.equal(saved.transactions[0].status, 'SUCCEEDED');
  assert.equal(saved.invoices.length, 1);
  assert.equal(saved.invoices[0].amount_pence, 5400);
  assert.equal(saved.invoices[0].billing_address_snapshot, 'PRIVATE_BILLING_ADDRESS');
  const events = (
    await pool.query(
      'SELECT action,actor_user_id,from_state,to_state FROM audit_event ORDER BY occurred_at',
    )
  ).rows;
  assert.ok(
    events.some(
      (event) =>
        event.action === 'BOOKING_COMPLETED' &&
        event.actor_user_id === technician.id &&
        event.from_state === 'CONFIRMED' &&
        event.to_state === 'COMPLETED',
    ),
  );
  assert.ok(events.some((event) => event.action === 'TRANSACTION_SUCCEEDED'));
  assert.ok(events.some((event) => event.action === 'INVOICE_ISSUED'));
});

test('US-BK-10 AC2: a declined charge keeps the service record and marks the balance OUTSTANDING', async () => {
  const { id } = await booking();
  const provider = gateway('decline');
  assert.deepEqual(await completeTechnicianJob(id, input, technician, options(provider)), {
    outcome: 'OUTSTANDING',
  });
  const saved = await state(id);
  assert.equal(saved.booking.status, 'COMPLETED');
  assert.equal(saved.booking.balance_status, 'OUTSTANDING');
  assert.equal(saved.records.length, 1);
  assert.equal(saved.transactions[0].status, 'FAILED');
  assert.equal(saved.invoices.length, 0);
  assert.equal(
    (
      await pool.query(
        "SELECT count(*)::int AS count FROM audit_event WHERE action = 'BALANCE_OUTSTANDING'",
      )
    ).rows[0].count,
    1,
  );
});

test('US-BK-10 AC3: too early returns 409 without work records, balance transactions or gateway calls', async () => {
  const { id } = await booking({ startMinutes: 60 });
  const provider = gateway();
  assert.equal((await getJobCompletion(id, technician)).allowed, false);
  await assert.rejects(
    completeTechnicianJob(id, input, technician, options(provider)),
    ConflictError,
  );
  const saved = await state(id);
  assert.equal(saved.booking.status, 'CONFIRMED');
  assert.equal(saved.records.length + saved.transactions.length + provider.calls.length, 0);
});

test('BR-37 / BR-45: the exact start instant is allowed by the database clock', async () => {
  const { id } = await booking();
  await withTransaction(async (db) => {
    await db.query(
      "UPDATE booking SET start_at = now(), end_at = now() + interval '1 hour' WHERE id = $1",
      [id],
    );
    assert.equal(
      (await completionRepo.lockAssignedForCompletion(id, technician.id, db)).started,
      true,
    );
  });
  assert.deepEqual(await completeTechnicianJob(id, input, technician, options(gateway())), {
    outcome: 'PAID',
  });
});

test('US-BK-10 AC3 [Sec]: another technician, missing IDs and malformed IDs are forbidden', async () => {
  const { id } = await booking();
  const provider = gateway();
  await assert.rejects(
    completeTechnicianJob(id, input, otherTechnician, options(provider)),
    ForbiddenError,
  );
  for (const candidate of [randomUUID(), 'not-a-uuid']) {
    await assert.rejects(
      completeTechnicianJob(candidate, input, technician, options(provider)),
      ForbiddenError,
    );
  }
  assert.equal(provider.calls.length, 0);
  assert.equal((await state(id)).records.length, 0);
});

test('US-BK-10 [Sec]: other roles cannot complete jobs', async () => {
  const { id } = await booking();
  const provider = gateway();
  for (const actor of [undefined, customer, admin, techAdmin, superAdmin, { role: 'TECHNICIAN' }]) {
    await assert.rejects(
      completeTechnicianJob(id, input, actor, options(provider)),
      ForbiddenError,
    );
  }
  assert.equal(provider.calls.length, 0);
});

test('BR-37: every state other than CONFIRMED is refused before any charge', async () => {
  const { id } = await booking();
  const provider = gateway();
  for (const status of [
    'PENDING_PAYMENT',
    'REASSIGNMENT_REQUIRED',
    'COMPLETED',
    'NO_SHOW',
    'CUSTOMER_CANCELLED',
    'CANCELLED_ADMIN',
    'EXPIRED',
    'UNRESOLVED',
  ]) {
    await pool.query('UPDATE booking SET status = $1 WHERE id = $2', [status, id]);
    await assert.rejects(
      completeTechnicianJob(id, input, technician, options(provider)),
      ConflictError,
    );
  }
  assert.equal((await state(id)).records.length, 0);
  assert.equal(provider.calls.length, 0);
});

test('BR-17: simultaneous completions create one record, one charge and one balance invoice', async () => {
  const { id } = await booking();
  const provider = gateway();
  const results = await Promise.allSettled([
    completeTechnicianJob(id, input, technician, options(provider)),
    completeTechnicianJob(id, input, technician, options(provider)),
  ]);
  assert.equal(results.filter((result) => result.status === 'fulfilled').length, 1);
  assert.ok(results.find((result) => result.status === 'rejected').reason instanceof ConflictError);
  const saved = await state(id);
  assert.equal(saved.records.length, 1);
  assert.equal(saved.transactions.length, 1);
  assert.equal(saved.invoices.length, 1);
  assert.equal(provider.calls.length, 1);
});

test('F/C-4 / F/C-8: a timeout preserves COMPLETED plus PENDING and never retries on another submission', async () => {
  const { id } = await booking();
  const provider = gateway(new GatewayError('GATEWAY_TIMEOUT'));
  assert.deepEqual(await completeTechnicianJob(id, input, technician, options(provider)), {
    outcome: 'PENDING',
  });
  const saved = await state(id);
  assert.equal(saved.booking.status, 'COMPLETED');
  assert.equal(saved.booking.balance_status, 'DEPOSIT_PAID');
  assert.equal(saved.transactions[0].status, 'PENDING');
  assert.equal(saved.records.length, 1);
  await assert.rejects(
    completeTechnicianJob(id, input, technician, options(provider)),
    ConflictError,
  );
  assert.equal(provider.calls.length, 1);
});

test('BR-41: deletion stays blocked between completion and balance settlement', async () => {
  const { id } = await booking();
  const provider = gateway('success', async () => {
    const blockers = await withTransaction((db) => customerBlockers(customer.id, { db }));
    assert.equal(blockers.hasActiveBookings, false);
    assert.equal(blockers.hasOutstandingBalance, true);
  });
  await completeTechnicianJob(id, input, technician, options(provider));
  const blockers = await withTransaction((db) => customerBlockers(customer.id, { db }));
  assert.deepEqual(blockers, { hasActiveBookings: false, hasOutstandingBalance: false });
});

test('BR-38: an audit failure rolls back completion and no gateway request is made', async () => {
  const { id } = await booking();
  const provider = gateway();
  await pool.query(
    "ALTER TABLE audit_event ADD CONSTRAINT fail_completion_audit CHECK (action <> 'BOOKING_COMPLETED')",
  );
  try {
    await assert.rejects(completeTechnicianJob(id, input, technician, options(provider)));
    const saved = await state(id);
    assert.equal(saved.booking.status, 'CONFIRMED');
    assert.equal(saved.records.length + saved.transactions.length + provider.calls.length, 0);
  } finally {
    await pool.query('ALTER TABLE audit_event DROP CONSTRAINT fail_completion_audit');
  }
});

test('BR-38 / F/C-8: a failed outcome commit preserves the work and leaves payment for reconciliation', async () => {
  const { id } = await booking();
  const provider = gateway();
  await pool.query(
    'ALTER TABLE invoice ADD CONSTRAINT fail_balance_invoice CHECK (amount_pence <> 5400)',
  );
  try {
    await assert.rejects(completeTechnicianJob(id, input, technician, options(provider)));
    const saved = await state(id);
    assert.equal(saved.booking.status, 'COMPLETED');
    assert.equal(saved.records.length, 1);
    assert.equal(saved.transactions[0].status, 'PENDING');
    await assert.rejects(
      completeTechnicianJob(id, input, technician, options(provider)),
      ConflictError,
    );
    assert.equal(provider.calls.length, 1);
  } finally {
    await pool.query('ALTER TABLE invoice DROP CONSTRAINT fail_balance_invoice');
  }
});

test('US-BK-10: optional mileage and admin bookings are recorded without a linked vehicle', async () => {
  const { id } = await booking({ adminBooking: true });
  await completeTechnicianJob(
    id,
    { workNotes: 'Admin job complete', mileageAtService: '' },
    technician,
    options(gateway()),
  );
  const saved = await state(id);
  assert.equal(saved.records[0].vehicle_id, null);
  assert.equal(saved.records[0].mileage_at_service, null);
});

test('US-BK-10 [Sec]: invalid notes and mileage cannot create work or payment records', async () => {
  const { id } = await booking();
  const provider = gateway();
  for (const invalid of [
    { workNotes: ' ' },
    { ...input, mileageAtService: -1 },
    { ...input, mileageAtService: 1.5 },
    { ...input, mileageAtService: true },
    { ...input, mileageAtService: ['12000'] },
    { ...input, mileageAtService: '2147483648' },
  ]) {
    await assert.rejects(
      completeTechnicianJob(id, invalid, technician, options(provider)),
      ValidationError,
    );
  }
  const saved = await state(id);
  assert.equal(saved.records.length + saved.transactions.length + provider.calls.length, 0);
});

test('US-BK-10 [Sec]: forged amounts and identities cannot change the balance or assigned technician', async () => {
  const { id } = await booking();
  const provider = gateway();
  await completeTechnicianJob(
    id,
    {
      ...input,
      amountPence: 1,
      technicianId: otherTechnician.id,
      vehicleId: randomUUID(),
      status: 'CONFIRMED',
      token: 'tok_other_synthetic_card',
    },
    technician,
    options(provider),
  );
  assert.equal(provider.calls[0].amountPence, 5400);
  assert.equal(provider.calls[0].token, token);
  assert.equal((await state(id)).records[0].technician_id, technician.id);
});

test('BR-22: an unavailable stored token leaves a completed job outstanding without a gateway call', async () => {
  const { id, depositId } = await booking();
  await pool.query(
    'UPDATE payment_transaction SET gateway_payment_token_encrypted = null WHERE id = $1',
    [depositId],
  );
  const provider = gateway();
  assert.deepEqual(await completeTechnicianJob(id, input, technician, options(provider)), {
    outcome: 'OUTSTANDING',
  });
  assert.equal(provider.calls.length, 0);
  assert.equal((await state(id)).records.length, 1);
});

test('BR-17/18: only the first start gets a memoised send capability, and it refuses an open transaction', async () => {
  const { id } = await booking();
  const prepared = await withTransaction((db) =>
    payments.startBalance({ bookingId: id, amountPence: 5400, actor: technician }, { db }),
  );
  await withTransaction(async () => {
    assert.throws(
      () => prepared.send({ deps: { gateway: gateway(), tokenCrypto } }),
      (error) => error.code === 'GATEWAY_IN_TRANSACTION',
    );
  });
  const second = await withTransaction((db) =>
    payments.startBalance({ bookingId: id, amountPence: 5400, actor: technician }, { db }),
  );
  assert.equal(second.send, null);
  const provider = gateway(new GatewayError('GATEWAY_TIMEOUT'));
  const dependencies = { gateway: provider, tokenCrypto };
  assert.deepEqual(await prepared.send({ deps: dependencies }), { outcome: 'UNKNOWN' });
  assert.deepEqual(await prepared.send({ deps: dependencies }), { outcome: 'UNKNOWN' });
  assert.equal(provider.calls.length, 1);
});
