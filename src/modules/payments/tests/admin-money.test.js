// T-64: the garage admin's money actions (US-BK-14, F/C-2.3; US-BK-15, F/C-4.1) and the gateway
// status (US-STF-06), with a fake gateway and real PostgreSQL in a schema of this file's own.
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { after, beforeEach, describe, test } from 'node:test';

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
const own = await createOwnSchema('t64_money', TABLES, {
  sequences: ['invoice_number_seq', 'credit_note_number_seq'],
});

const { pool, withTransaction } = await import('../../../shared/db.js');
const { ConflictError, ForbiddenError, NotFoundError, ValidationError } =
  await import('../../../shared/errors.js');
const payments = await import('../index.js');
const { GatewayError } = await import('../gateway-client.js');

const ADMIN = Object.freeze({ id: '00000000-0000-4000-8000-0000000064a1', role: 'GARAGE_ADMIN' });
const ADMIN_2 = Object.freeze({ id: '00000000-0000-4000-8000-0000000064a2', role: 'GARAGE_ADMIN' });
const TECH_ADMIN = Object.freeze({ id: randomUUID(), role: 'TECH_ADMIN' });
const NOT_GARAGE_ADMIN = [
  TECH_ADMIN,
  { id: randomUUID(), role: 'TECHNICIAN' },
  { id: randomUUID(), role: 'CUSTOMER' },
  { id: randomUUID(), role: 'SUPER_ADMIN' },
  null,
  undefined,
];

/** `answers` maps a charge reference to 'declined' or an error to throw; the rest succeed. */
function fakeGateway(answers = {}) {
  const calls = [];
  return {
    calls,
    async refund(input) {
      // BR-18: the PENDING rows are committed before the gateway hears about them.
      const { rows } = await pool.query(
        `SELECT status FROM payment_transaction WHERE idempotency_key = $1`,
        [`${input.bookingId}:SERVICE_REFUND:${input.sequence}`],
      );
      assert.equal(rows[0]?.status, 'PENDING');
      calls.push(input);
      const answer = answers[input.chargeRef];
      if (answer instanceof Error) throw answer;
      if (answer === 'declined') return { status: 'FAILED', failureCode: 'refund_failed' };
      return { status: 'SUCCEEDED', refundRef: `rf_${randomUUID().slice(0, 12)}` };
    },
  };
}

after(async () => {
  await pool.end();
  await own.drop();
});

beforeEach(async () => {
  await pool.query(`TRUNCATE ${TABLES.join(', ')}`);
  for (const [i, { id }] of [ADMIN, ADMIN_2].entries()) {
    await pool.query(
      `INSERT INTO app_user (id, email, role, status) VALUES ($1, $2, 'GARAGE_ADMIN', 'ACTIVE')`,
      [id, `admin${i}@test.invalid`],
    );
  }
});

async function charge(bookingId, type, amountPence, ref) {
  const { rows } = await pool.query(
    `INSERT INTO payment_transaction (booking_id, type, status, amount_pence, idempotency_key,
       gateway_tx_ref, completed_at)
     VALUES ($1, $2, 'SUCCEEDED', $3, $4, $5, now()) RETURNING id`,
    [bookingId, type, amountPence, `${bookingId}:${type}`, ref],
  );
  await pool.query(
    `INSERT INTO invoice (invoice_number, document_type, transaction_id, booking_id,
       customer_name_snapshot, billing_address_snapshot, registration_snapshot,
       service_name_snapshot, amount_pence)
     VALUES ($1, 'INVOICE', $2, $3, 'Tess Payer', '1 High Street', 'T64 PAY', 'Full service', $4)`,
    [`T-${randomUUID()}`, rows[0].id, bookingId, amountPence],
  );
  return rows[0].id;
}

/** A £60 booking: £6 deposit paid, and the £54 balance too when it is SETTLED. */
async function booking({ status = 'COMPLETED', balanceStatus = 'SETTLED' } = {}) {
  const id = randomUUID();
  await pool.query(
    `INSERT INTO booking (id, created_by, service_type_id, service_name_snapshot,
       duration_minutes_snapshot, price_pence_snapshot, deposit_pence, balance_pence,
       admin_note, day, start_at, end_at, bay_number, technician_id, status, balance_status)
     VALUES ($1, $2, $3, 'Full service', 60, 6000, 600, 5400, 'test', '2026-01-05',
       '2026-01-05T09:00:00Z', '2026-01-05T10:00:00Z', 1, $2, $4, $5)`,
    [id, ADMIN.id, randomUUID(), status, balanceStatus],
  );
  const depositRef = `ch_dep_${id.slice(0, 8)}`;
  const balanceRef = `ch_bal_${id.slice(0, 8)}`;
  const depositId = await charge(id, 'DEPOSIT', 600, depositRef);
  const balanceId =
    balanceStatus === 'SETTLED' ? await charge(id, 'BALANCE', 5400, balanceRef) : null;
  return { id, depositId, depositRef, balanceId, balanceRef };
}

const refund = (id, refundPercent, expectedRefundablePence, options = {}) =>
  payments.refundGoodwill(
    id,
    { refundPercent, reason: options.reason ?? 'Poor job', expectedRefundablePence },
    options.actor ?? ADMIN,
    { requestId: options.requestId, deps: { gateway: options.gateway ?? fakeGateway() } },
  );

async function refundRows(bookingId) {
  const { rows } = await pool.query(
    `SELECT status, amount_pence, idempotency_key, refunds_transaction_id, reason, processed_by
     FROM payment_transaction WHERE booking_id = $1 AND type = 'SERVICE_REFUND'
     ORDER BY idempotency_key`,
    [bookingId],
  );
  return rows;
}

async function bookingRow(id) {
  const { rows } = await pool.query(`SELECT status, balance_status FROM booking WHERE id = $1`, [
    id,
  ]);
  return rows[0];
}

describe('T-64 / US-BK-14, F/C-2.3: refundGoodwill', () => {
  test('ERD G-1: a refund larger than one charge is split, balance first, then deposit', async () => {
    const b = await booking();
    const gateway = fakeGateway();
    const requestId = randomUUID();
    const result = await refund(b.id, 95, 6000, { gateway, requestId });

    assert.equal(result.outcome, 'REFUNDED');
    assert.equal(result.amountPence, 5700);
    assert.deepEqual(
      result.refunds.map((r) => [r.amountPence, r.outcome]),
      [
        [5400, 'SUCCEEDED'],
        [300, 'SUCCEEDED'],
      ],
    );
    // MS-BK-08: each part goes against its own original charge.
    assert.deepEqual(gateway.calls, [
      {
        bookingId: b.id,
        type: 'SERVICE_REFUND',
        sequence: 1,
        chargeRef: b.balanceRef,
        amountPence: 5400,
      },
      {
        bookingId: b.id,
        type: 'SERVICE_REFUND',
        sequence: 2,
        chargeRef: b.depositRef,
        amountPence: 300,
      },
    ]);
    const common = { status: 'SUCCEEDED', reason: 'Poor job', processed_by: ADMIN.id };
    assert.deepEqual(await refundRows(b.id), [
      {
        ...common,
        amount_pence: 5400,
        idempotency_key: `${b.id}:SERVICE_REFUND:1`,
        refunds_transaction_id: b.balanceId,
      },
      {
        ...common,
        amount_pence: 300,
        idempotency_key: `${b.id}:SERVICE_REFUND:2`,
        refunds_transaction_id: b.depositId,
      },
    ]);
    const { rows: notes } = await pool.query(
      `SELECT invoice_number, amount_pence, customer_name_snapshot FROM invoice
       WHERE booking_id = $1 AND document_type = 'CREDIT_NOTE' ORDER BY invoice_number`,
      [b.id],
    );
    assert.deepEqual(
      notes.map((n) => [n.invoice_number, n.amount_pence, n.customer_name_snapshot]),
      [
        [result.refunds[0].creditNoteNumber, 5400, 'Tess Payer'],
        [result.refunds[1].creditNoteNumber, 300, 'Tess Payer'],
      ],
    );
    // BR-44: who, why and how much, for each part.
    const { rows: events } = await pool.query(
      `SELECT actor_user_id, reason, details, request_id FROM audit_event
       WHERE action = 'TRANSACTION_STARTED'`,
    );
    assert.equal(events.length, 2);
    assert.ok(events.every((e) => e.actor_user_id === ADMIN.id && e.reason === 'Poor job'));
    assert.ok(events.every((e) => e.request_id === requestId));
    assert.deepEqual(events.map((e) => e.details.amountPence).sort(), [300, 5400]);
  });

  for (const status of ['COMPLETED', 'NO_SHOW', 'UNRESOLVED']) {
    test(`BR-27: ${status} can be refunded and its status never changes`, async () => {
      const b = await booking({ status, balanceStatus: 'DEPOSIT_PAID' });
      assert.equal((await refund(b.id, 50, 600)).amountPence, 300);
      assert.deepEqual(await bookingRow(b.id), { status, balance_status: 'DEPOSIT_PAID' });
    });
  }

  test('F/C-2.3 V2: any other status is 409 and nothing is recorded', async () => {
    for (const status of [
      'CONFIRMED',
      'REASSIGNMENT_REQUIRED',
      'CUSTOMER_CANCELLED',
      'CANCELLED_ADMIN',
      'EXPIRED',
    ]) {
      const b = await booking({ status, balanceStatus: 'DEPOSIT_PAID' });
      await assert.rejects(refund(b.id, 50, 600), ConflictError);
      await assert.rejects(payments.goodwillAccount(b.id, ADMIN), ConflictError);
      assert.deepEqual(await refundRows(b.id), []);
      await pool.query('DELETE FROM booking');
    }
  });

  test('US-BK-14 AC1: refused when total refunds would exceed what the gateway collected', async () => {
    const b = await booking();
    await refund(b.id, 60, 6000);
    const gateway = fakeGateway();
    await assert.rejects(refund(b.id, 41, 2400, { gateway }), (err) => {
      assert.ok(err instanceof ValidationError);
      assert.match(err.fields.refundPercent, /more than can still be refunded/);
      return true;
    });
    assert.deepEqual(gateway.calls, []);
    // Exactly the rest is fine: £18 left of the balance, then the £6 deposit.
    const rest = await refund(b.id, 40, 2400);
    assert.deepEqual(
      rest.refunds.map((r) => r.amountPence),
      [1800, 600],
    );
    assert.equal((await payments.goodwillAccount(b.id, ADMIN)).refundablePence, 0);
  });

  test('US-BK-14 AC1: a manual settlement is not refundable through the gateway (BR-27)', async () => {
    const b = await booking({ balanceStatus: 'OUTSTANDING' });
    await payments.settleManually(b.id, { externalReference: 'TILL-1' }, ADMIN);
    assert.deepEqual(await payments.goodwillAccount(b.id, ADMIN), {
      collectedPence: 600,
      refundedPence: 0,
      refundPendingPence: 0,
      refundablePence: 600,
    });
    const gateway = fakeGateway();
    assert.equal((await refund(b.id, 100, 600, { gateway })).amountPence, 600);
    assert.deepEqual(
      gateway.calls.map((c) => c.chargeRef),
      [b.depositRef],
    );
  });

  test('BR-17: a double-click refunds once', async () => {
    const b = await booking();
    const gateway = fakeGateway();
    const both = await Promise.allSettled([
      refund(b.id, 20, 6000, { gateway }),
      refund(b.id, 20, 6000, { gateway }),
    ]);
    assert.deepEqual(both.map((r) => r.status).sort(), ['fulfilled', 'rejected']);
    assert.ok(both.find((r) => r.status === 'rejected').reason instanceof ConflictError);
    assert.equal(gateway.calls.length, 1);
    // The same form sent again later is refused too.
    await assert.rejects(refund(b.id, 20, 6000, { gateway }), ConflictError);
    assert.equal(gateway.calls.length, 1);
  });

  test('EC-15: two admins refunding at once cannot exceed the cap', async () => {
    const b = await booking();
    // Hold the booking's lock until both are waiting for it, so they really do overlap.
    const holder = await pool.connect();
    await holder.query('BEGIN');
    await holder.query('SELECT 1 FROM booking WHERE id = $1 FOR UPDATE', [b.id]);
    const both = Promise.allSettled([
      refund(b.id, 60, 6000),
      refund(b.id, 60, 6000, { actor: ADMIN_2 }),
    ]);
    for (let waiting = 0; waiting < 2;) {
      const { rows } = await pool.query(
        `SELECT count(*)::int AS n FROM pg_stat_activity
         WHERE wait_event_type = 'Lock' AND query LIKE '%balance_pence FROM booking%'`,
      );
      waiting = rows[0].n;
    }
    await holder.query('COMMIT');
    holder.release();
    assert.deepEqual((await both).map((r) => r.status).sort(), ['fulfilled', 'rejected']);
    assert.equal((await payments.goodwillAccount(b.id, ADMIN)).refundedPence, 3600);
  });

  test('BR-28: a declined part joins the failed refunds queue and still counts against the cap', async () => {
    const b = await booking();
    const gateway = fakeGateway({ [b.balanceRef]: 'declined' });
    const result = await refund(b.id, 100, 6000, { gateway });
    assert.equal(result.outcome, 'PENDING');
    assert.deepEqual(
      result.refunds.map((r) => [r.outcome, r.creditNoteNumber !== null]),
      [
        ['FAILED', false],
        ['SUCCEEDED', true],
      ],
    );
    const queue = await payments.listFailedRefunds(ADMIN);
    assert.deepEqual(
      queue.map((q) => [q.type, q.amountPence]),
      [['SERVICE_REFUND', 5400]],
    );
    assert.deepEqual(await payments.goodwillAccount(b.id, ADMIN), {
      collectedPence: 6000,
      refundedPence: 600,
      refundPendingPence: 5400,
      refundablePence: 0,
    });
    await assert.rejects(refund(b.id, 1, 0), ValidationError);

    // F/C-8: once the garage refunds it outside the system, it counts once, not twice.
    await pool.query(
      `INSERT INTO payment_transaction (booking_id, type, status, amount_pence,
         refunds_transaction_id, replaces_transaction_id, external_reference, processed_by)
       SELECT booking_id, type, 'SUCCEEDED', amount_pence, refunds_transaction_id, id, 'BACS-1', $2
       FROM payment_transaction WHERE booking_id = $1 AND status = 'FAILED'`,
      [b.id, ADMIN.id],
    );
    const account = await payments.goodwillAccount(b.id, ADMIN);
    assert.equal(account.refundedPence, 6000);
    assert.equal(account.refundPendingPence, 0);
    assert.equal(account.refundablePence, 0);
  });

  test('F/C-2.3: an unknown outcome stays PENDING, is never resent and counts against the cap', async () => {
    const b = await booking({ status: 'NO_SHOW', balanceStatus: 'DEPOSIT_PAID' });
    const gateway = fakeGateway({ [b.depositRef]: new GatewayError('GATEWAY_TIMEOUT') });
    const result = await refund(b.id, 50, 600, { gateway });
    assert.equal(result.outcome, 'PENDING');
    assert.equal(result.refunds[0].outcome, 'UNKNOWN');
    assert.equal(gateway.calls.length, 1);
    assert.equal((await refundRows(b.id))[0].status, 'PENDING');
    assert.equal((await payments.goodwillAccount(b.id, ADMIN)).refundablePence, 300);
    // The next refund gets a key of its own.
    await refund(b.id, 10, 300);
    assert.deepEqual(
      (await refundRows(b.id)).map((r) => r.idempotency_key),
      [`${b.id}:SERVICE_REFUND:1`, `${b.id}:SERVICE_REFUND:2`],
    );
  });

  test('F/C-2.3 V3: no reason, or not a whole number from 1 to 100, is 400', async () => {
    const b = await booking();
    for (const refundPercent of [0, 101, -5, 12.5, '50', NaN, undefined]) {
      await assert.rejects(refund(b.id, refundPercent, 6000), ValidationError);
    }
    for (const reason of ['', '   ', 'x'.repeat(501)]) {
      await assert.rejects(refund(b.id, 50, 6000, { reason }), ValidationError);
    }
    await assert.rejects(refund(b.id, 50, undefined), ValidationError);
    assert.deepEqual(await refundRows(b.id), []);
  });

  test('MS-BK-09 [Sec]: garage admin only (403)', async () => {
    const b = await booking();
    for (const actor of NOT_GARAGE_ADMIN) {
      const input = { refundPercent: 50, reason: 'x', expectedRefundablePence: 6000 };
      await assert.rejects(payments.refundGoodwill(b.id, input, actor), ForbiddenError);
      await assert.rejects(payments.goodwillAccount(b.id, actor), ForbiddenError);
    }
    assert.deepEqual(await refundRows(b.id), []);
  });

  test('an unknown or malformed booking is 404', async () => {
    for (const id of [randomUUID(), "1' OR '1'='1", undefined]) {
      await assert.rejects(refund(id, 50, 600), NotFoundError);
      await assert.rejects(payments.goodwillAccount(id, ADMIN), NotFoundError);
    }
  });

  test('BR-18: refused inside an open transaction', async () => {
    const b = await booking();
    await assert.rejects(
      withTransaction(() => refund(b.id, 50, 6000)),
      (err) => err.code === 'GATEWAY_IN_TRANSACTION',
    );
    assert.deepEqual(await refundRows(b.id), []);
  });
});

describe('T-64 / US-BK-15, F/C-4.1: settleManually', () => {
  const settle = (id, externalReference = 'TILL-0042', actor = ADMIN, options) =>
    payments.settleManually(id, { externalReference }, actor, options);

  async function settlements(id) {
    const { rows } = await pool.query(
      `SELECT id, status, amount_pence, external_reference, processed_by, idempotency_key,
              gateway_tx_ref FROM payment_transaction
       WHERE booking_id = $1 AND type = 'MANUAL_SETTLEMENT'`,
      [id],
    );
    return rows;
  }

  test('US-BK-15 AC1: the balance becomes SETTLED and the reference and staff ID are recorded', async () => {
    const b = await booking({ balanceStatus: 'OUTSTANDING' });
    const result = await settle(b.id, '  TILL-0042  ');
    assert.equal(result.amountPence, 5400);
    assert.deepEqual(await bookingRow(b.id), { status: 'COMPLETED', balance_status: 'SETTLED' });
    const [{ id, ...row }] = await settlements(b.id);
    assert.deepEqual(row, {
      status: 'SUCCEEDED',
      amount_pence: 5400,
      external_reference: 'TILL-0042',
      processed_by: ADMIN.id,
      idempotency_key: null,
      gateway_tx_ref: null,
    });
    const { rows } = await pool.query(
      `SELECT invoice_number, document_type, amount_pence, billing_address_snapshot
       FROM invoice WHERE transaction_id = $1`,
      [id],
    );
    assert.deepEqual(rows, [
      {
        invoice_number: result.invoiceNumber,
        document_type: 'INVOICE',
        amount_pence: 5400,
        billing_address_snapshot: '1 High Street',
      },
    ]);
    const { rows: events } = await pool.query(
      `SELECT entity_type, entity_id, actor_user_id, from_state, to_state FROM audit_event
       WHERE action = 'MANUAL_SETTLEMENT_RECORDED'`,
    );
    assert.deepEqual(events, [
      {
        entity_type: 'BOOKING',
        entity_id: b.id,
        actor_user_id: ADMIN.id,
        from_state: 'OUTSTANDING',
        to_state: 'SETTLED',
      },
    ]);
    assert.deepEqual(await payments.listOutstandingBalances(ADMIN), []);
  });

  test('BR-39: a missing reference is 400 and the balance stays OUTSTANDING', async () => {
    const b = await booking({ balanceStatus: 'OUTSTANDING' });
    for (const reference of ['', '   ', 'x'.repeat(101), 'a\u0000b', null, 42]) {
      await assert.rejects(settle(b.id, reference), ValidationError);
    }
    assert.equal((await bookingRow(b.id)).balance_status, 'OUTSTANDING');
    assert.deepEqual(await settlements(b.id), []);
  });

  test('F/C-4.1 V2: nothing outstanding is 409; an unknown booking is 404', async () => {
    for (const balanceStatus of ['DEPOSIT_PAID', 'SETTLED']) {
      const b = await booking({ balanceStatus });
      await assert.rejects(settle(b.id), ConflictError);
      assert.deepEqual(await settlements(b.id), []);
    }
    await assert.rejects(settle(randomUUID()), NotFoundError);
  });

  test('two admins settling at once: one settlement, one 409', async () => {
    const b = await booking({ balanceStatus: 'OUTSTANDING' });
    const both = await Promise.allSettled([settle(b.id, 'A'), settle(b.id, 'B', ADMIN_2)]);
    assert.deepEqual(both.map((r) => r.status).sort(), ['fulfilled', 'rejected']);
    assert.ok(both.find((r) => r.status === 'rejected').reason instanceof ConflictError);
    assert.equal((await settlements(b.id)).length, 1);
  });

  test('all or nothing: no invoice, no settlement', async () => {
    const b = await booking({ balanceStatus: 'OUTSTANDING' });
    await pool.query('DELETE FROM invoice WHERE booking_id = $1', [b.id]);
    await assert.rejects(settle(b.id), /no deposit invoice/);
    assert.equal((await bookingRow(b.id)).balance_status, 'OUTSTANDING');
    assert.deepEqual(await settlements(b.id), []);
  });

  test('MS-BK-09 [Sec]: garage admin only (403)', async () => {
    const b = await booking({ balanceStatus: 'OUTSTANDING' });
    for (const actor of NOT_GARAGE_ADMIN) {
      await assert.rejects(
        payments.settleManually(b.id, { externalReference: 'x' }, actor),
        ForbiddenError,
      );
    }
    assert.deepEqual(await settlements(b.id), []);
  });
});

describe('T-64 / US-STF-06: gatewayStatus', () => {
  const status = (health, actor = TECH_ADMIN) =>
    payments.gatewayStatus(actor, { deps: { gateway: { health } } });

  test('US-STF-06 AC1: reachable or not', async () => {
    assert.deepEqual(await status(async () => ({ status: 'ok' })), { reachable: true });
    for (const code of ['GATEWAY_TIMEOUT', 'GATEWAY_NETWORK_ERROR', 'GATEWAY_HTTP_ERROR']) {
      const down = async () => {
        throw new GatewayError(code, 500);
      };
      // US-STF-06 AC2 [Sec]: one flag; no address, key or error detail.
      assert.deepEqual(await status(down), { reachable: false });
    }
  });

  test('AD-06 [Sec]: tech admin only (403)', async () => {
    for (const actor of [ADMIN, ...NOT_GARAGE_ADMIN.filter((a) => a !== TECH_ADMIN)]) {
      await assert.rejects(
        payments.gatewayStatus(actor, { deps: { gateway: { health: async () => ({}) } } }),
        ForbiddenError,
      );
    }
  });
});
