// T-41: the deposit refund (F/C-2.1, F/C-2.2; BR-17, BR-18, BR-28; MS-BK-08; ERD §5), with
// a fake gateway and real PostgreSQL in a schema of this file's own. The callers (customer
// and admin cancellation) come later; these tests drive the payments interface directly.
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { after, before, beforeEach, describe, test } from 'node:test';

import { createOwnSchema } from '../../bookings/tests/helpers/own-schema.js';

const TABLES = [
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
const own = await createOwnSchema('t41_refund', TABLES, {
  sequences: ['invoice_number_seq', 'credit_note_number_seq'],
});

const { pool, withTransaction } = await import('../../../shared/db.js');
const payments = await import('../index.js');
const { createTokenCrypto } = await import('../crypto.js');
const { GatewayError } = await import('../gateway-client.js');

const tokenCrypto = createTokenCrypto({ tokenEncryptionKey: 'ef'.repeat(32) });
const CUSTOMER = Object.freeze({ id: '00000000-0000-4000-8000-0000000041d1', role: 'CUSTOMER' });
const ADMIN = Object.freeze({ id: '00000000-0000-4000-8000-0000000041d2', role: 'GARAGE_ADMIN' });
const CHARGE = 'ch_deposit_41xx';

/** A fake gateway refund: `answer` is 'ok', 'declined', or a GatewayError to throw. */
function fakeGateway(answer = 'ok') {
  const calls = [];
  return {
    calls,
    async refund(input) {
      calls.push(input);
      if (answer instanceof Error) throw answer;
      if (answer === 'declined') return { status: 'FAILED', failureCode: 'refund_failed' };
      return {
        status: 'SUCCEEDED',
        refundRef: `rf_${input.bookingId.slice(0, 8)}`,
        chargeRef: input.chargeRef,
        amountPence: input.amountPence,
      };
    },
  };
}
const deps = (gateway) => ({ gateway, tokenCrypto });

before(async () => {
  const { rows } = await pool.query(`SELECT current_setting('search_path') AS path`);
  assert.equal(rows[0].path, own.schema);
});

after(async () => {
  await pool.end();
  await own.drop();
});

let bookingId;
let depositId;
beforeEach(async () => {
  await pool.query(`TRUNCATE ${TABLES.join(', ')}`);
  await pool.query(
    `INSERT INTO app_user (id, email, role, status) VALUES ($1, 'a@test.invalid', 'GARAGE_ADMIN', 'ACTIVE')`,
    [ADMIN.id],
  );
  bookingId = randomUUID();
  await pool.query(
    `INSERT INTO booking (id, created_by, service_type_id, service_name_snapshot,
       duration_minutes_snapshot, price_pence_snapshot, deposit_pence, balance_pence,
       admin_note, day, start_at, end_at, bay_number, technician_id, status, balance_status)
     VALUES ($1, $2, $3, 'Full service', 60, 6000, 601, 5399, 'test', '2099-01-05',
       '2099-01-05T09:00:00Z', '2099-01-05T10:00:00Z', 1, $2, 'CUSTOMER_CANCELLED', 'DEPOSIT_PAID')`,
    [bookingId, ADMIN.id, randomUUID()],
  );
  // A paid deposit with its invoice, as T-41's checkout leaves it.
  const { rows } = await pool.query(
    `INSERT INTO payment_transaction (booking_id, type, status, amount_pence, idempotency_key,
       gateway_tx_ref, completed_at)
     VALUES ($1, 'DEPOSIT', 'SUCCEEDED', 601, $2, $3, now()) RETURNING id`,
    [bookingId, `${bookingId}:DEPOSIT`, CHARGE],
  );
  depositId = rows[0].id;
  await pool.query(
    `INSERT INTO invoice (invoice_number, document_type, transaction_id, booking_id,
       customer_name_snapshot, billing_address_snapshot, registration_snapshot,
       service_name_snapshot, amount_pence)
     VALUES ('INV-000001', 'INVOICE', $1, $2, 'Tess Payer', '1 High Street', 'T41 RFD',
       'Full service', 601)`,
    [depositId, bookingId],
  );
});

const startRefund = (input = {}) =>
  withTransaction((db) =>
    payments.startDepositRefund({ bookingId, actor: CUSTOMER, ...input }, { db }),
  );

async function refunds() {
  const { rows } = await pool.query(
    `SELECT status, amount_pence, idempotency_key, refunds_transaction_id, gateway_tx_ref,
            reason, processed_by, last_error_code
     FROM payment_transaction WHERE type = 'DEPOSIT_REFUND'`,
  );
  return rows;
}

describe('T-41 / F/C-2.1, F/C-2.2 step 1: the PENDING refund row', () => {
  test('BR-17, BR-18: the full deposit, keyed booking + DEPOSIT_REFUND, linked to the deposit charge', async () => {
    const started = await startRefund();
    assert.equal(started.status, 'PENDING');
    assert.equal(started.amountPence, 601);
    const [row] = await refunds();
    assert.equal(row.idempotency_key, `${bookingId}:DEPOSIT_REFUND`);
    assert.equal(row.refunds_transaction_id, depositId, 'MS-BK-08: against its own charge');
    assert.equal(row.reason, null, 'a customer refund keeps no reason or staff member');
    assert.equal(row.processed_by, null);
    const { rows } = await pool.query(
      `SELECT action, reason FROM audit_event WHERE entity_id = $1`,
      [started.transactionId],
    );
    assert.deepEqual(rows, [{ action: 'TRANSACTION_STARTED', reason: 'DEPOSIT_REFUND' }]);
  });

  test('BR-17: asking twice gives the same row', async () => {
    const a = await startRefund();
    const b = await startRefund();
    assert.equal(b.transactionId, a.transactionId);
    assert.equal((await refunds()).length, 1);
  });

  test('F/C-2.2: an admin refund is the percentage rounded to the penny, with reason and admin', async () => {
    const started = await startRefund({ actor: ADMIN, percent: 50, reason: 'Garage closed' });
    assert.equal(started.amountPence, 301, '601 x 50 / 100 = 300.5, rounded to 301');
    const [row] = await refunds();
    assert.equal(row.reason, 'Garage closed');
    assert.equal(row.processed_by, ADMIN.id);
  });

  test('F/C-2.2: a percentage that is not a whole number from 1 to 100 is refused', async () => {
    for (const percent of [0, 101, 12.5, '50']) {
      await assert.rejects(startRefund({ percent }), TypeError);
    }
    assert.deepEqual(await refunds(), []);
  });

  test('no paid deposit: nothing to refund', async () => {
    await pool.query(`UPDATE payment_transaction SET status = 'FAILED' WHERE id = $1`, [depositId]);
    assert.equal(await startRefund(), null);
    assert.deepEqual(await refunds(), []);
  });

  test('BR-18: starting outside a transaction is refused', async () => {
    await assert.rejects(
      payments.startDepositRefund({ bookingId }, { db: pool }),
      /needs the client from withTransaction/,
    );
  });
});

describe('T-41 / F/C-2.1, F/C-2.2 steps 2 and 3: the gateway refund', () => {
  test('Succeeded: the row is SUCCEEDED and a credit note copies the deposit invoice', async () => {
    const { transactionId } = await startRefund();
    const gateway = fakeGateway();
    const result = await payments.sendDepositRefund(
      { transactionId, actor: CUSTOMER },
      { deps: deps(gateway) },
    );
    assert.equal(result.outcome, 'SUCCEEDED');
    assert.match(result.creditNoteNumber, /^CN-\d{6}$/);
    assert.deepEqual(gateway.calls, [
      { bookingId, type: 'DEPOSIT_REFUND', chargeRef: CHARGE, amountPence: 601 },
    ]);

    const [row] = await refunds();
    assert.equal(row.status, 'SUCCEEDED');
    assert.equal(row.gateway_tx_ref, `rf_${bookingId.slice(0, 8)}`);

    const { rows } = await pool.query(
      `SELECT invoice_number, document_type, customer_name_snapshot, billing_address_snapshot,
              registration_snapshot, service_name_snapshot, amount_pence
       FROM invoice WHERE transaction_id = $1`,
      [transactionId],
    );
    assert.deepEqual(rows, [
      {
        invoice_number: result.creditNoteNumber,
        document_type: 'CREDIT_NOTE',
        customer_name_snapshot: 'Tess Payer',
        billing_address_snapshot: '1 High Street',
        registration_snapshot: 'T41 RFD',
        service_name_snapshot: 'Full service',
        amount_pence: 601,
      },
    ]);
  });

  test('BR-17: sending again after a success changes nothing and calls no gateway', async () => {
    const { transactionId } = await startRefund();
    await payments.sendDepositRefund({ transactionId }, { deps: deps(fakeGateway()) });
    const again = fakeGateway();
    const result = await payments.sendDepositRefund({ transactionId }, { deps: deps(again) });
    assert.equal(result.outcome, 'SUCCEEDED');
    assert.equal(again.calls.length, 0);
    const { rows } = await pool.query(
      `SELECT count(*)::int AS n FROM invoice WHERE document_type = 'CREDIT_NOTE'`,
    );
    assert.equal(rows[0].n, 1);
  });

  test('BR-28: a declined refund is FAILED, for the admin queue, with no credit note', async () => {
    const { transactionId } = await startRefund();
    const result = await payments.sendDepositRefund(
      { transactionId },
      { deps: deps(fakeGateway('declined')) },
    );
    assert.equal(result.outcome, 'FAILED');
    const [row] = await refunds();
    assert.equal(row.status, 'FAILED');
    assert.equal(row.last_error_code, 'REFUND_FAILED');
    const { rows } = await pool.query(
      `SELECT count(*)::int AS n FROM invoice WHERE document_type = 'CREDIT_NOTE'`,
    );
    assert.equal(rows[0].n, 0);
  });

  test('BR-28: the gateway refusing the charge (404, 422) is FAILED too', async () => {
    const { transactionId } = await startRefund();
    const result = await payments.sendDepositRefund(
      { transactionId },
      { deps: deps(fakeGateway(new GatewayError('GATEWAY_HTTP_ERROR', 422))) },
    );
    assert.equal(result.outcome, 'FAILED');
    assert.equal((await refunds())[0].last_error_code, 'REFUND_REFUSED');
  });

  for (const error of [
    new GatewayError('GATEWAY_TIMEOUT'),
    new GatewayError('GATEWAY_NETWORK_ERROR'),
    new GatewayError('GATEWAY_HTTP_ERROR', 503),
  ]) {
    test(`F/C-8: an unknown outcome (${error.code} ${error.httpStatus ?? ''}) leaves the row PENDING`, async () => {
      const { transactionId } = await startRefund();
      const result = await payments.sendDepositRefund(
        { transactionId },
        { deps: deps(fakeGateway(error)) },
      );
      assert.equal(result.outcome, 'UNKNOWN');
      assert.equal((await refunds())[0].status, 'PENDING');
    });
  }

  test('BR-18: sending from inside a transaction is refused before the gateway is called', async () => {
    const { transactionId } = await startRefund();
    const gateway = fakeGateway();
    await assert.rejects(
      withTransaction(() => payments.sendDepositRefund({ transactionId }, { deps: deps(gateway) })),
      { code: 'GATEWAY_IN_TRANSACTION' },
    );
    assert.equal(gateway.calls.length, 0);
  });

  test('only a DEPOSIT_REFUND row can be sent', async () => {
    await assert.rejects(
      payments.sendDepositRefund({ transactionId: depositId }, { deps: deps(fakeGateway()) }),
      TypeError,
    );
  });
});

describe('T-53 / W-17: depositRefundState', () => {
  test('no refund yet: NONE', async () => {
    assert.deepEqual(await payments.depositRefundState(bookingId), {
      status: 'NONE',
      amountPence: null,
      creditNoteNumber: null,
    });
  });

  test('PENDING once started, then SUCCEEDED with its credit note', async () => {
    const { transactionId } = await startRefund();
    assert.deepEqual(await payments.depositRefundState(bookingId), {
      status: 'PENDING',
      amountPence: 601,
      creditNoteNumber: null,
    });
    const { creditNoteNumber } = await payments.sendDepositRefund(
      { transactionId, actor: CUSTOMER },
      { deps: deps(fakeGateway()) },
    );
    assert.match(creditNoteNumber, /^CN-/);
    assert.deepEqual(await payments.depositRefundState(bookingId), {
      status: 'SUCCEEDED',
      amountPence: 601,
      creditNoteNumber,
    });
  });

  test('FAILED when the gateway refuses it (BR-28)', async () => {
    const { transactionId } = await startRefund();
    await payments.sendDepositRefund(
      { transactionId, actor: CUSTOMER },
      { deps: deps(fakeGateway('declined')) },
    );
    assert.equal((await payments.depositRefundState(bookingId)).status, 'FAILED');
  });
});
