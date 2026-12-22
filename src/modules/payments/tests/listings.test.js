// T-96: the read-only money lists (US-GAD-02; W-28, W-31, W-37, W-42; BR-28) through the
// public payments interface, against real PostgreSQL in a schema of this file's own.
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { after, before, beforeEach, describe, test } from 'node:test';

import { createOwnSchema } from '../../bookings/tests/helpers/own-schema.js';

const TABLES = ['booking', 'payment_transaction', 'invoice'];
const own = await createOwnSchema('t96_list', TABLES);

const { pool } = await import('../../../shared/db.js');
const payments = await import('../index.js');
const { ForbiddenError, ValidationError } = await import('../../../shared/errors.js');

const GARAGE_ADMIN = Object.freeze({ id: randomUUID(), role: 'GARAGE_ADMIN' });
const TECH_ADMIN = Object.freeze({ id: randomUUID(), role: 'TECH_ADMIN' });
const OTHERS = [
  { id: randomUUID(), role: 'CUSTOMER' },
  { id: randomUUID(), role: 'TECHNICIAN' },
  { id: randomUUID(), role: 'SUPER_ADMIN' },
  { role: 'GARAGE_ADMIN' },
  undefined,
];
// Stands in for an encrypted card token: it must never come out of any list.
const TOKEN = 'enc-t96-never-listed';

before(async () => {
  const { rows } = await pool.query(`SELECT current_setting('search_path') AS path`);
  assert.equal(rows[0].path, own.schema);
});

after(async () => {
  await pool.end();
  await own.drop();
});

beforeEach(() => pool.query(`TRUNCATE ${TABLES.join(', ')}`));

/** A bare customer booking: only what the lists read is meaningful. */
async function booking({ start = '2099-01-05T09:00:00Z', registration = 'T96 ONE', balance } = {}) {
  const id = randomUUID();
  await pool.query(
    `INSERT INTO booking (id, customer_id, vehicle_id, created_by, service_type_id,
       service_name_snapshot, duration_minutes_snapshot, price_pence_snapshot, deposit_pence,
       balance_pence, registration_snapshot, day, start_at, end_at, bay_number, technician_id,
       status, balance_status)
     VALUES ($1, $2, $3, $2, $4, 'Full service', 60, 6000, 600, 5400, $5,
       ($6::timestamptz)::date, $6, $6::timestamptz + interval '1 hour', 1, $4,
       'COMPLETED', $7)`,
    [id, randomUUID(), randomUUID(), randomUUID(), registration, start, balance ?? 'DEPOSIT_PAID'],
  );
  return id;
}

/** A transaction `minutesAgo` old. */
async function transaction(bookingId, type, status, minutesAgo, extra = {}) {
  const id = randomUUID();
  await pool.query(
    `INSERT INTO payment_transaction (id, booking_id, type, status, amount_pence,
       idempotency_key, gateway_tx_ref, gateway_payment_token_encrypted,
       refunds_transaction_id, replaces_transaction_id, external_reference, processed_by,
       reason, last_error_code, created_at, completed_at)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14,
       now() - make_interval(mins => $15::int),
       CASE WHEN $4 = 'PENDING' THEN NULL ELSE now() - make_interval(mins => $15::int) END)`,
    [
      id,
      bookingId,
      type,
      status,
      extra.amountPence ?? 600,
      extra.external ? null : `${bookingId}:${type}:${id}`,
      status === 'SUCCEEDED' && !extra.external ? `gw_${id.slice(0, 8)}` : null,
      type === 'DEPOSIT' ? TOKEN : null,
      extra.refunds ?? null,
      extra.replaces ?? null,
      extra.external ?? null,
      extra.external ? GARAGE_ADMIN.id : null,
      extra.reason ?? null,
      status === 'FAILED' ? (extra.error ?? 'CARD_DECLINED') : null,
      minutesAgo,
    ],
  );
  return id;
}

async function invoice(transactionId, bookingId, number, documentType = 'INVOICE') {
  await pool.query(
    `INSERT INTO invoice (invoice_number, document_type, transaction_id, booking_id,
       customer_name_snapshot, billing_address_snapshot, registration_snapshot,
       service_name_snapshot, amount_pence)
     VALUES ($1, $2, $3, $4, 'Private Person', '1 Secret Street', 'T96 ONE', 'Full service', 600)`,
    [number, documentType, transactionId, bookingId],
  );
}

describe('T-96 / US-GAD-02 AC1: listTransactions', () => {
  test('US-GAD-02 AC1: each transaction with its booking, type, status, amount, date and invoice', async () => {
    const b = await booking();
    const deposit = await transaction(b, 'DEPOSIT', 'SUCCEEDED', 30);
    await invoice(deposit, b, 'INV-000001');
    const refund = await transaction(b, 'DEPOSIT_REFUND', 'SUCCEEDED', 20, { refunds: deposit });
    await invoice(refund, b, 'CN-000001', 'CREDIT_NOTE');
    const failed = await transaction(b, 'BALANCE', 'FAILED', 10, { amountPence: 5400 });

    const { transactions, hasMore } = await payments.listTransactions({}, GARAGE_ADMIN);
    assert.equal(hasMore, false);
    assert.deepEqual(
      transactions.map((t) => t.id),
      [failed, refund, deposit],
      'newest first',
    );
    const [f, r, d] = transactions;
    assert.equal(d.bookingId, b);
    assert.equal(d.type, 'DEPOSIT');
    assert.equal(d.status, 'SUCCEEDED');
    assert.equal(d.amountPence, 600);
    assert.match(d.createdAt, /^\d{4}-\d\d-\d\dT.*Z$/);
    assert.deepEqual(d.document, { id: d.document.id, number: 'INV-000001', type: 'INVOICE' });
    assert.deepEqual(r.document.type, 'CREDIT_NOTE');
    assert.equal(f.document, null, 'a failed charge has no invoice');
    assert.equal(f.lastErrorCode, 'CARD_DECLINED');
    assert.equal(f.completedAt !== null, true);
  });

  test('US-STF-06 AC1: the tech admin sees the same list, with the gateway reference', async () => {
    const b = await booking();
    const deposit = await transaction(b, 'DEPOSIT', 'SUCCEEDED', 5);
    const { transactions } = await payments.listTransactions({}, TECH_ADMIN);
    assert.equal(transactions[0].id, deposit);
    assert.equal(transactions[0].gatewayTxRef, `gw_${deposit.slice(0, 8)}`);
  });

  test('US-GAD-02: a page at a time, newest first', async () => {
    const b = await booking();
    const ids = [];
    for (let i = 0; i < 5; i += 1) ids.unshift(await transaction(b, 'BALANCE', 'FAILED', 50 - i));
    const first = await payments.listTransactions({ limit: 2 }, GARAGE_ADMIN);
    assert.deepEqual(
      first.transactions.map((t) => t.id),
      ids.slice(0, 2),
    );
    assert.equal(first.hasMore, true);
    const last = await payments.listTransactions({ limit: 2, offset: 4 }, GARAGE_ADMIN);
    assert.deepEqual(
      last.transactions.map((t) => t.id),
      ids.slice(4),
    );
    assert.equal(last.hasMore, false);
  });

  test('a page is 50 by default and never more than 200 (400 outside 1–200, or a bad offset)', async () => {
    const b = await booking();
    for (let i = 0; i < 51; i += 1) await transaction(b, 'BALANCE', 'FAILED', i);
    const page = await payments.listTransactions(undefined, GARAGE_ADMIN);
    assert.equal(page.transactions.length, 50);
    assert.equal(page.hasMore, true);
    for (const bad of [
      { limit: 0 },
      { limit: 201 },
      { limit: 2.5 },
      { limit: '5' },
      { offset: -1 },
      { offset: 'x' },
    ]) {
      await assert.rejects(payments.listTransactions(bad, GARAGE_ADMIN), ValidationError);
    }
  });

  test('an empty list when there are no transactions', async () => {
    assert.deepEqual(await payments.listTransactions({}, GARAGE_ADMIN), {
      transactions: [],
      hasMore: false,
    });
  });

  test('MS-BK-09, AD-06 [Sec]: no other role may list transactions (403)', async () => {
    for (const actor of OTHERS) {
      await assert.rejects(payments.listTransactions({}, actor), ForbiddenError);
    }
  });
});

describe('T-96 / W-31: listInvoicesForBooking', () => {
  test('W-31: the booking’s invoices and credit notes, in the order issued; no one else’s', async () => {
    const b = await booking();
    const other = await booking({ registration: 'T96 TWO' });
    const deposit = await transaction(b, 'DEPOSIT', 'SUCCEEDED', 30);
    await invoice(deposit, b, 'INV-000001');
    const refund = await transaction(b, 'DEPOSIT_REFUND', 'SUCCEEDED', 20, { refunds: deposit });
    await invoice(refund, b, 'CN-000001', 'CREDIT_NOTE');
    const theirs = await transaction(other, 'DEPOSIT', 'SUCCEEDED', 25);
    await invoice(theirs, other, 'INV-000002');

    const list = await payments.listInvoicesForBooking(b, GARAGE_ADMIN);
    assert.deepEqual(
      list.map((i) => [i.number, i.documentType, i.transactionType]),
      [
        ['INV-000001', 'INVOICE', 'DEPOSIT'],
        ['CN-000001', 'CREDIT_NOTE', 'DEPOSIT_REFUND'],
      ],
    );
    assert.equal(list[0].transactionId, deposit);
    assert.equal(list[0].amountPence, 600);
    assert.match(list[0].issuedAt, /Z$/);
  });

  test('none, an unknown booking or a malformed ID: an empty list', async () => {
    const b = await booking();
    assert.deepEqual(await payments.listInvoicesForBooking(b, GARAGE_ADMIN), []);
    assert.deepEqual(await payments.listInvoicesForBooking(randomUUID(), GARAGE_ADMIN), []);
    assert.deepEqual(await payments.listInvoicesForBooking("1' OR '1'='1", GARAGE_ADMIN), []);
  });

  test('MS-BK-09 [Sec]: garage admin only (403 for the tech admin and everyone else)', async () => {
    const b = await booking();
    for (const actor of [TECH_ADMIN, ...OTHERS]) {
      await assert.rejects(payments.listInvoicesForBooking(b, actor), ForbiddenError);
    }
  });
});

describe('T-96 / US-GAD-02 AC2: listOutstandingBalances', () => {
  test('US-GAD-02 AC2, F/C-4.1: OUTSTANDING balances, soonest start first, with the failed charge', async () => {
    const later = await booking({
      start: '2099-02-01T09:00:00Z',
      registration: 'T96 LTR',
      balance: 'OUTSTANDING',
    });
    const sooner = await booking({
      start: '2099-01-10T09:00:00Z',
      registration: 'T96 SNR',
      balance: 'OUTSTANDING',
    });
    await booking({ balance: 'SETTLED' });
    await booking({ balance: 'DEPOSIT_PAID' });
    await transaction(sooner, 'BALANCE', 'FAILED', 30, {
      amountPence: 5400,
      error: 'CARD_DECLINED',
    });
    await transaction(sooner, 'BALANCE', 'FAILED', 10, {
      amountPence: 5400,
      error: 'GATEWAY_TIMEOUT',
    });

    const queue = await payments.listOutstandingBalances(GARAGE_ADMIN);
    assert.deepEqual(
      queue.map((q) => q.bookingId),
      [sooner, later],
    );
    assert.equal(queue[0].registrationSnapshot, 'T96 SNR');
    assert.equal(queue[0].balancePence, 5400);
    assert.equal(queue[0].startAt, '2099-01-10T09:00:00.000Z');
    assert.equal(queue[0].lastErrorCode, 'GATEWAY_TIMEOUT', 'the most recent failed charge');
    assert.equal(queue[1].failedAt, null, 'no failed charge recorded');
  });

  test('W-37 empty state: no outstanding balances', async () => {
    await booking({ balance: 'SETTLED' });
    assert.deepEqual(await payments.listOutstandingBalances(GARAGE_ADMIN), []);
  });

  test('MS-BK-09 [Sec]: garage admin only (403 for the tech admin and everyone else)', async () => {
    for (const actor of [TECH_ADMIN, ...OTHERS]) {
      await assert.rejects(payments.listOutstandingBalances(actor), ForbiddenError);
    }
  });
});

describe('T-96 / US-GAD-02 AC2, BR-28: listFailedRefunds', () => {
  test('US-GAD-02 AC2, BR-28, F/C-8: FAILED refunds, oldest first, with their booking', async () => {
    const b = await booking({ registration: 'T96 RFD' });
    const deposit = await transaction(b, 'DEPOSIT', 'SUCCEEDED', 90);
    const newer = await transaction(b, 'DEPOSIT_REFUND', 'FAILED', 10, {
      refunds: deposit,
      amountPence: 300,
      reason: 'Garage closed',
      error: 'REFUND_FAILED',
    });
    const older = await transaction(b, 'SERVICE_REFUND', 'FAILED', 60, { refunds: deposit });
    await transaction(b, 'DEPOSIT_REFUND', 'SUCCEEDED', 5, { refunds: deposit });
    await transaction(b, 'DEPOSIT_REFUND', 'PENDING', 4, { refunds: deposit });
    await transaction(b, 'BALANCE', 'FAILED', 3);

    const queue = await payments.listFailedRefunds(GARAGE_ADMIN);
    assert.deepEqual(
      queue.map((q) => q.id),
      [older, newer],
    );
    const n = queue[1];
    assert.equal(n.bookingId, b);
    assert.equal(n.type, 'DEPOSIT_REFUND');
    assert.equal(n.amountPence, 300);
    assert.equal(n.reason, 'Garage closed');
    assert.equal(n.lastErrorCode, 'REFUND_FAILED');
    assert.equal(n.registrationSnapshot, 'T96 RFD');
    assert.equal(n.startAt, '2099-01-05T09:00:00.000Z');
  });

  test('ERD G-3: a failed refund completed outside the system leaves the queue', async () => {
    const b = await booking();
    const deposit = await transaction(b, 'DEPOSIT', 'SUCCEEDED', 90);
    const failed = await transaction(b, 'DEPOSIT_REFUND', 'FAILED', 30, { refunds: deposit });
    const stillOpen = await transaction(b, 'DEPOSIT_REFUND', 'FAILED', 20, { refunds: deposit });
    await transaction(b, 'DEPOSIT_REFUND', 'SUCCEEDED', 10, {
      refunds: deposit,
      replaces: failed,
      external: 'BACS-T96-1',
    });
    assert.deepEqual(
      (await payments.listFailedRefunds(GARAGE_ADMIN)).map((q) => q.id),
      [stillOpen],
    );
  });

  test('W-37 empty state, and the W-28 counts are the lists’ lengths', async () => {
    assert.deepEqual(await payments.listFailedRefunds(GARAGE_ADMIN), []);
    const b = await booking({ balance: 'OUTSTANDING' });
    const deposit = await transaction(b, 'DEPOSIT', 'SUCCEEDED', 90);
    await transaction(b, 'DEPOSIT_REFUND', 'FAILED', 30, { refunds: deposit });
    assert.equal((await payments.listFailedRefunds(GARAGE_ADMIN)).length, 1);
    assert.equal((await payments.listOutstandingBalances(GARAGE_ADMIN)).length, 1);
  });

  test('MS-BK-09 [Sec]: garage admin only (403 for the tech admin and everyone else)', async () => {
    for (const actor of [TECH_ADMIN, ...OTHERS]) {
      await assert.rejects(payments.listFailedRefunds(actor), ForbiddenError);
    }
  });
});

describe('T-96 / US-GAD-02 AC3 [Sec]: what the lists never show', () => {
  test('US-GAD-02 AC3, BR-22 [Sec]: no list shows a card token, a customer name or an address', async () => {
    const b = await booking({ balance: 'OUTSTANDING' });
    const deposit = await transaction(b, 'DEPOSIT', 'SUCCEEDED', 30);
    await invoice(deposit, b, 'INV-000001');
    await transaction(b, 'DEPOSIT_REFUND', 'FAILED', 20, { refunds: deposit });
    const shown = JSON.stringify([
      await payments.listTransactions({}, GARAGE_ADMIN),
      await payments.listTransactions({}, TECH_ADMIN),
      await payments.listInvoicesForBooking(b, GARAGE_ADMIN),
      await payments.listOutstandingBalances(GARAGE_ADMIN),
      await payments.listFailedRefunds(GARAGE_ADMIN),
    ]);
    for (const secret of [TOKEN, 'token', 'Private Person', '1 Secret Street']) {
      assert.equal(shown.toLowerCase().includes(secret.toLowerCase()), false, secret);
    }
  });
});
