/**
 * T-68.4 manual settlement integration through the public
 * T-64 payment contract using isolated PostgreSQL records.
 */

import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { after, beforeEach, describe, test } from 'node:test';

import { createOwnSchema } from '../../bookings/tests/helpers/own-schema.js';

const tables = [
  'app_user',
  'customer_profile',
  'staff_profile',
  'vehicle',
  'bay',
  'calendar_day',
  'booking',
  'payment_transaction',
  'invoice',
  'audit_event',
];

const own = await createOwnSchema('t68_settlement', tables, {
  sequences: ['invoice_number_seq', 'credit_note_number_seq'],
});

const { pool } = await import('../../../shared/db.js');

const { ConflictError, ForbiddenError, NotFoundError, ValidationError } =
  await import('../../../shared/errors.js');

const { recordManualSettlement } = await import('../manual-settlement-action.js');

const admin = {
  id: randomUUID(),
  role: 'GARAGE_ADMIN',
};

const secondAdmin = {
  id: randomUUID(),
  role: 'GARAGE_ADMIN',
};

after(async () => {
  await pool.end();
  await own.drop();
});

beforeEach(async () => {
  await pool.query(`TRUNCATE ${tables.join(', ')}`);

  for (const actor of [admin, secondAdmin]) {
    await pool.query(
      `INSERT INTO app_user (id, email, role, status)
       VALUES ($1, $2, 'GARAGE_ADMIN', 'ACTIVE')`,
      [actor.id, `${actor.id}@test.invalid`],
    );
  }
});

async function createBooking({ balanceStatus = 'OUTSTANDING', includeInvoice = true } = {}) {
  const id = randomUUID();

  await pool.query(
    `INSERT INTO booking (
       id, created_by, service_type_id,
       service_name_snapshot,
       duration_minutes_snapshot,
       price_pence_snapshot,
       deposit_pence, balance_pence,
       admin_note, day, start_at, end_at,
       bay_number, technician_id,
       status, balance_status
     )
     VALUES (
       $1, $2, $3, 'Full service',
       60, 6000, 600, 5400,
       'T68 synthetic booking',
       '2026-01-05',
       '2026-01-05T09:00:00Z',
       '2026-01-05T10:00:00Z',
       1, $2, 'COMPLETED', $4
     )`,
    [id, admin.id, randomUUID(), balanceStatus],
  );

  const deposit = await pool.query(
    `INSERT INTO payment_transaction (
       booking_id, type, status, amount_pence,
       idempotency_key, gateway_tx_ref, completed_at
     )
     VALUES (
       $1, 'DEPOSIT', 'SUCCEEDED', 600,
       $2, $3, now()
     )
     RETURNING id`,
    [id, `${id}:DEPOSIT`, `test-deposit-${id}`],
  );

  const depositId = deposit.rows[0].id;

  if (includeInvoice) {
    await pool.query(
      `INSERT INTO invoice (
         invoice_number, document_type, transaction_id,
         booking_id, customer_name_snapshot,
         billing_address_snapshot, registration_snapshot,
         service_name_snapshot, amount_pence
       )
       VALUES (
         $1, 'INVOICE', $2, $3,
         'Synthetic Customer',
         'Synthetic Test Address',
         'TEST107',
         'Full service',
         600
       )`,
      [`T68-${randomUUID()}`, depositId, id],
    );
  }

  return { id, depositId };
}

function settle(id, externalReference = 'TILL-107', actor = admin, options = {}) {
  return recordManualSettlement(id, { externalReference }, actor, options);
}

async function readBooking(id) {
  const result = await pool.query(`SELECT * FROM booking WHERE id = $1`, [id]);

  return result.rows[0];
}

async function settlements(id) {
  const result = await pool.query(
    `SELECT *
     FROM payment_transaction
     WHERE booking_id = $1
       AND type = 'MANUAL_SETTLEMENT'
     ORDER BY id`,
    [id],
  );

  return result.rows;
}

async function documents(id) {
  const result = await pool.query(
    `SELECT *
     FROM invoice
     WHERE booking_id = $1
     ORDER BY invoice_number`,
    [id],
  );

  return result.rows;
}

async function settlementEvents(id) {
  const result = await pool.query(
    `SELECT *
     FROM audit_event
     WHERE entity_type = 'BOOKING'
       AND entity_id = $1
       AND action = 'MANUAL_SETTLEMENT_RECORDED'`,
    [id],
  );

  return result.rows;
}

describe('T-68.4 successful PostgreSQL settlement', () => {
  test('US-BK-15 AC1: changes outstanding balance to settled', async () => {
    const { id } = await createBooking();

    assert.equal((await readBooking(id)).balance_status, 'OUTSTANDING');

    await settle(id);

    assert.equal((await readBooking(id)).balance_status, 'SETTLED');
  });

  test('preserves the completed booking status', async () => {
    const { id } = await createBooking();

    await settle(id);

    assert.equal((await readBooking(id)).status, 'COMPLETED');
  });

  test('returns the authoritative outstanding balance', async () => {
    const { id } = await createBooking();

    const result = await settle(id);

    assert.equal(result.amountPence, 5400);
    assert.ok(result.invoiceNumber);
  });

  test('records exactly one successful manual transaction', async () => {
    const { id } = await createBooking();

    await settle(id);

    const rows = await settlements(id);

    assert.equal(rows.length, 1);
    assert.equal(rows[0].status, 'SUCCEEDED');
    assert.equal(rows[0].amount_pence, 5400);
    assert.ok(rows[0].completed_at);
  });

  test('records the normalised external payment reference', async () => {
    const { id } = await createBooking();

    await settle(id, '  COUNTER-107  ');

    const [payment] = await settlements(id);

    assert.equal(payment.external_reference, 'COUNTER-107');
  });

  test('records the authenticated administrator identity', async () => {
    const { id } = await createBooking();

    await settle(id, 'TILL-107', secondAdmin);

    const [payment] = await settlements(id);

    assert.equal(payment.processed_by, secondAdmin.id);
  });

  test('does not generate gateway transaction references or keys', async () => {
    const { id } = await createBooking();

    await settle(id);

    const [payment] = await settlements(id);

    assert.equal(payment.gateway_tx_ref, null);
    assert.equal(payment.idempotency_key, null);
  });

  test('preserves the original successful deposit', async () => {
    const { id, depositId } = await createBooking();

    const payment = async () =>
      (await pool.query('SELECT * FROM payment_transaction WHERE id = $1', [depositId])).rows[0];

    const before = await payment();

    await settle(id);

    assert.deepEqual(await payment(), before);
  });

  test('ignores submitted financial and administrator overrides', async () => {
    const { id } = await createBooking();

    await recordManualSettlement(
      id,
      {
        externalReference: 'COUNTER-107',
        amountPence: 1,
        balancePence: 1,
        processedBy: secondAdmin.id,
        role: 'SUPER_ADMIN',
        gatewayReference: 'UNTRUSTED',
      },
      admin,
    );

    const [payment] = await settlements(id);

    assert.equal(payment.amount_pence, 5400);
    assert.equal(payment.processed_by, admin.id);
    assert.equal(payment.gateway_tx_ref, null);
  });

  test('accepts a 100-character payment reference', async () => {
    const { id } = await createBooking();

    const reference = 'A'.repeat(100);

    await settle(id, reference);

    const [payment] = await settlements(id);

    assert.equal(payment.external_reference, reference);
  });
});

describe('T-68.4 balance invoice integration', () => {
  test('issues exactly one additional balance invoice', async () => {
    const { id } = await createBooking();

    assert.equal((await documents(id)).length, 1);

    await settle(id);

    const invoices = await documents(id);

    assert.equal(invoices.length, 2);
    assert.ok(invoices.every((invoice) => invoice.document_type === 'INVOICE'));
  });

  test('associates the returned invoice with the manual transaction', async () => {
    const { id } = await createBooking();

    const result = await settle(id);

    const [payment] = await settlements(id);

    const invoice = (await documents(id)).find(
      (document) => document.transaction_id === payment.id,
    );

    assert.ok(invoice);
    assert.equal(invoice.invoice_number, result.invoiceNumber);
    assert.equal(invoice.amount_pence, 5400);
    assert.equal(invoice.booking_id, id);
  });

  test('preserves customer and service invoice snapshots', async () => {
    const { id, depositId } = await createBooking();

    await settle(id);

    const invoices = await documents(id);

    const deposit = invoices.find((invoice) => invoice.transaction_id === depositId);

    const balance = invoices.find((invoice) => invoice.transaction_id !== depositId);

    assert.ok(deposit);
    assert.ok(balance);

    for (const field of [
      'customer_name_snapshot',
      'billing_address_snapshot',
      'registration_snapshot',
      'service_name_snapshot',
    ]) {
      assert.equal(balance[field], deposit[field]);
    }
  });

  test('does not create a credit note for settlement', async () => {
    const { id } = await createBooking();

    await settle(id);

    const result = await pool.query(
      `SELECT invoice_number
       FROM invoice
       WHERE booking_id = $1
         AND document_type = 'CREDIT_NOTE'`,
      [id],
    );

    assert.equal(result.rowCount, 0);
  });
});

describe('T-68.4 settlement audit integration', () => {
  test('records exactly one settlement audit event', async () => {
    const { id } = await createBooking();

    await settle(id);

    assert.equal((await settlementEvents(id)).length, 1);
  });

  test('records the administrator and balance transition', async () => {
    const { id } = await createBooking();

    await settle(id, 'TILL-107', secondAdmin);

    const [event] = await settlementEvents(id);

    assert.equal(event.actor_user_id, secondAdmin.id);
    assert.equal(event.actor_role_snapshot, 'GARAGE_ADMIN');
    assert.equal(event.from_state, 'OUTSTANDING');
    assert.equal(event.to_state, 'SETTLED');
  });

  test('propagates the trusted request correlation identifier', async () => {
    const { id } = await createBooking();

    const requestId = randomUUID();

    await settle(id, 'TILL-107', admin, { requestId });

    const [event] = await settlementEvents(id);

    assert.equal(event.request_id, requestId);
  });
});

describe('T-68.4 rejected settlement integrity', () => {
  test('BR-39: missing reference keeps the balance outstanding', async () => {
    const { id } = await createBooking();

    await assert.rejects(settle(id, ''), ValidationError);

    assert.equal((await readBooking(id)).balance_status, 'OUTSTANDING');

    assert.equal((await settlements(id)).length, 0);
    assert.equal((await documents(id)).length, 1);
    assert.equal((await settlementEvents(id)).length, 0);
  });

  test('rejects an already settled balance', async () => {
    const { id } = await createBooking();

    await settle(id);

    await assert.rejects(settle(id, 'SECOND-REFERENCE'), ConflictError);

    assert.equal((await settlements(id)).length, 1);
    assert.equal((await documents(id)).length, 2);
    assert.equal((await settlementEvents(id)).length, 1);
  });

  test('rejects an unknown booking', async () => {
    await assert.rejects(settle(randomUUID()), NotFoundError);
  });

  test('technician rejection leaves all financial records unchanged', async () => {
    const { id } = await createBooking();

    const before = await readBooking(id);

    await assert.rejects(
      settle(id, 'TILL-107', {
        id: randomUUID(),
        role: 'TECHNICIAN',
      }),
      ForbiddenError,
    );

    assert.deepEqual(await readBooking(id), before);
    assert.equal((await settlements(id)).length, 0);
    assert.equal((await documents(id)).length, 1);
  });

  test('invoice failure rolls back the complete settlement', async () => {
    const { id } = await createBooking({
      includeInvoice: false,
    });

    const before = await readBooking(id);

    await assert.rejects(settle(id), /no deposit invoice/i);

    assert.deepEqual(await readBooking(id), before);
    assert.equal((await settlements(id)).length, 0);
    assert.equal((await settlementEvents(id)).length, 0);
    assert.equal((await documents(id)).length, 0);
  });

  test('concurrent administrators create one settlement and one conflict', async () => {
    const { id } = await createBooking();

    const results = await Promise.allSettled([
      settle(id, 'COUNTER-A', admin),
      settle(id, 'COUNTER-B', secondAdmin),
    ]);

    const successful = results.filter((result) => result.status === 'fulfilled');

    const rejected = results.filter((result) => result.status === 'rejected');

    assert.equal(successful.length, 1);
    assert.equal(rejected.length, 1);
    assert.ok(rejected[0].reason instanceof ConflictError);

    assert.equal((await settlements(id)).length, 1);
    assert.equal((await documents(id)).length, 2);
    assert.equal((await settlementEvents(id)).length, 1);

    const [payment] = await settlements(id);
    const [event] = await settlementEvents(id);

    const winner = results[0].status === 'fulfilled' ? admin : secondAdmin;

    assert.equal(payment.processed_by, winner.id);
    assert.equal(event.actor_user_id, winner.id);
  });
});
