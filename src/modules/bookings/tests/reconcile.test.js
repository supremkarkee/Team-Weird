// T-66: reconciliation (F/C-8, CFG-16) and refunds completed outside the system (BR-28), with a
// fake gateway and real PostgreSQL in a schema of this file's own.
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { after, beforeEach, describe, test } from 'node:test';

import { createOwnSchema } from './helpers/own-schema.js';

const TABLES = [
  'garage_config',
  'bay',
  'calendar_day',
  'technician_unavailability',
  'app_user',
  'staff_profile',
  'customer_profile',
  'vehicle',
  'booking',
  'service_record',
  'payment_transaction',
  'invoice',
  'audit_event',
];
const own = await createOwnSchema('t66_reconcile', TABLES, {
  sequences: ['invoice_number_seq', 'credit_note_number_seq'],
});
delete process.env.RECONCILE_AFTER_MINUTES;

const { pool } = await import('../../../shared/db.js');
const { isInTransaction } = await import('../../../shared/transaction-context.js');
const { ConflictError, ForbiddenError, NotFoundError, ValidationError } =
  await import('../../../shared/errors.js');
const bookings = await import('../index.js');
const payments = await import('../../payments/index.js');
const { createTokenCrypto } = await import('../../payments/crypto.js');
const { createIdempotencyKey, GatewayError } = await import('../../payments/gateway-client.js');

const CUSTOMER = '00000000-0000-4000-8000-0000000066c1';
const TECH = '00000000-0000-4000-8000-0000000066f1';
const ADMIN = Object.freeze({ id: '00000000-0000-4000-8000-0000000066a1', role: 'GARAGE_ADMIN' });
const CAR = '33333333-3333-4333-8333-3333333366a1';
const SERVICE = '11111111-1111-4111-8111-1111111166a1';
const tokenCrypto = createTokenCrypto({ tokenEncryptionKey: 'ab'.repeat(32) });

/** What the gateway remembers, by key: a result, or an error to throw. Nothing can be charged. */
let answers;
let gateway;
beforeEach(async () => {
  answers = new Map();
  gateway = {
    lookups: [],
    refunds: [],
    async lookupRequest({ bookingId, type, sequence }) {
      assert.equal(isInTransaction(), false, 'BR-18: never inside a transaction');
      const key = createIdempotencyKey(bookingId, type, sequence);
      gateway.lookups.push(key);
      const result = answers.get(key);
      if (result instanceof Error) throw result;
      return result ? { idempotencyKey: key, result } : null;
    },
    // Only a late deposit with no free slot starts a refund, and it is a new one (F/C-6.2).
    async refund(input) {
      gateway.refunds.push(input);
      return { status: 'SUCCEEDED', refundRef: `rf_${randomUUID().slice(0, 12)}` };
    },
    charge: () => assert.fail('reconciliation never charges a card'),
    createCheckoutSession: () => assert.fail('reconciliation never opens a card page'),
  };

  await pool.query(`TRUNCATE ${[...TABLES, 'service_type'].join(', ')}`);
  await pool.query(
    `INSERT INTO garage_config (time_zone, operating_days, opening_time, closing_time,
       horizon_days, deposit_percent, self_cancel_minutes, max_active_bookings,
       max_checkout_holds, no_show_grace_minutes)
     VALUES ('Europe/London', 'MON-FRI', '09:00', '17:00', 60, 10, 120, 2, 1, 30)`,
  );
  await pool.query('INSERT INTO bay (bay_number) VALUES (1)');
  await pool.query(
    `INSERT INTO app_user (id, email, role, status) VALUES
       ($1, 'c@test.invalid', 'CUSTOMER', 'ACTIVE'), ($2, 't@test.invalid', 'TECHNICIAN', 'ACTIVE'),
       ($3, 'a@test.invalid', 'GARAGE_ADMIN', 'ACTIVE')`,
    [CUSTOMER, TECH, ADMIN.id],
  );
  await pool.query(
    `INSERT INTO customer_profile (user_id, full_name, phone_number, billing_address)
     VALUES ($1, 'Cass Customer', '+447700900066', '1 High Street')`,
    [CUSTOMER],
  );
  await pool.query(`INSERT INTO staff_profile (user_id, full_name) VALUES ($1, 'Tech One')`, [
    TECH,
  ]);
  await pool.query(
    `INSERT INTO service_type (id, name, duration_minutes, price_pence, is_active)
     VALUES ($1, 'Full service', 60, 6000, true)`,
    [SERVICE],
  );
  await pool.query(
    `INSERT INTO vehicle (id, owner_id, registration_number, make, model, manufacture_year, fuel_type)
     VALUES ($1, $2, 'T66 REC', 'Ford', 'Focus', 2020, 'PETROL')`,
    [CAR, CUSTOMER],
  );
});

after(async () => {
  await pool.end();
  await own.drop();
});

const reconcile = () => bookings.reconcilePayments({ paymentDeps: { gateway, tokenCrypto } });

/** A customer's booking at 10:00 on 5 January 2099, a Monday. */
async function booking({ status = 'PENDING_PAYMENT', balanceStatus = 'AWAITING_DEPOSIT' } = {}) {
  await pool.query(`INSERT INTO calendar_day (day) VALUES ('2099-01-05') ON CONFLICT DO NOTHING`);
  const { rows } = await pool.query(
    `INSERT INTO booking (customer_id, vehicle_id, created_by, service_type_id,
       service_name_snapshot, duration_minutes_snapshot, price_pence_snapshot, deposit_pence,
       balance_pence, registration_snapshot, day, start_at, end_at, bay_number, technician_id,
       status, balance_status, expires_at)
     VALUES ($1, $2, $1, $3, 'Full service', 60, 6000, 600, 5400, 'T66 REC', '2099-01-05',
       '2099-01-05T10:00:00Z', '2099-01-05T11:00:00Z', 1, $4, $5, $6,
       CASE WHEN $5::text = 'PENDING_PAYMENT' THEN now() - interval '6 minutes' END)
     RETURNING id`,
    [CUSTOMER, CAR, SERVICE, TECH, status, balanceStatus],
  );
  return rows[0].id;
}

async function transaction(bookingId, type, amountPence, extra = {}) {
  const { status = 'PENDING', minutesAgo = 11, sequence, refunds = null, ref = null } = extra;
  const { rows } = await pool.query(
    `INSERT INTO payment_transaction (booking_id, type, status, amount_pence, idempotency_key,
       refunds_transaction_id, gateway_tx_ref, created_at)
     VALUES ($1, $2, $3, $4, $5, $6, $7, now() - make_interval(mins => $8)) RETURNING id`,
    [
      bookingId,
      type,
      status,
      amountPence,
      createIdempotencyKey(bookingId, type, sequence),
      refunds,
      ref,
      minutesAgo,
    ],
  );
  return rows[0].id;
}

/** A paid deposit with its invoice, as checkout leaves it. */
async function paidDeposit(bookingId) {
  const id = await transaction(bookingId, 'DEPOSIT', 600, {
    status: 'SUCCEEDED',
    ref: `ch_${bookingId.slice(0, 8)}`,
  });
  await pool.query(
    `INSERT INTO invoice (invoice_number, document_type, transaction_id, booking_id,
       customer_name_snapshot, billing_address_snapshot, registration_snapshot,
       service_name_snapshot, amount_pence)
     VALUES ('INV-DEP', 'INVOICE', $1, $2, 'Cass Customer', '1 High Street', 'T66 REC',
       'Full service', 600)`,
    [id, bookingId],
  );
  return id;
}

const session = (bookingId, status, extra = {}) => ({
  id: 'cs_test_66',
  reference: bookingId,
  status,
  amountPence: 600,
  chargeRef: `ch_${bookingId.slice(0, 8)}`,
  token: 'tok_never_shown_66',
  ...extra,
});

const one = async (sql, values) => (await pool.query(sql, values)).rows[0];
const bookingRow = (id) =>
  one('SELECT status, balance_status, technician_id FROM booking WHERE id = $1', [id]);
const transactionRow = (id) =>
  one(
    `SELECT status, last_error_code, gateway_payment_token_encrypted AS token
     FROM payment_transaction WHERE id = $1`,
    [id],
  );
const documents = async () =>
  (await pool.query('SELECT document_type, amount_pence FROM invoice ORDER BY issued_at')).rows;
async function assertAllSystem() {
  const { rows } = await pool.query(
    `SELECT DISTINCT actor_type, actor_user_id, actor_role_snapshot FROM audit_event`,
  );
  assert.deepEqual(rows, [
    { actor_type: 'SYSTEM', actor_user_id: null, actor_role_snapshot: null },
  ]);
}
const RESOLVED = { resolved: 1, waiting: 0, failed: 0 };
const WAITING = { resolved: 0, waiting: 1, failed: 0 };

describe('T-66 / CFG-16: what is looked up', () => {
  test('only transactions PENDING for more than 10 minutes, by their key', async () => {
    const id = await booking();
    const deposit = await transaction(id, 'DEPOSIT', 600, { minutesAgo: 9 });
    assert.deepEqual(await reconcile(), { resolved: 0, waiting: 0, failed: 0 });
    assert.deepEqual(gateway.lookups, []);

    await pool.query(
      `UPDATE payment_transaction SET created_at = now() - interval '11 minutes' WHERE id = $1`,
      [deposit],
    );
    await reconcile();
    assert.deepEqual(gateway.lookups, [`${id}:DEPOSIT`]);
    await reconcile();
    assert.equal(gateway.lookups.length, 1, 'settled, so never looked up again');
  });
});

describe('T-66 / F/C-8: deposits', () => {
  test('T-70: staff deposit can settle without a browser return or customer profile', async () => {
    const id = await booking();
    await pool.query(
      "UPDATE booking SET created_by=$2,customer_id=NULL,vehicle_id=NULL,registration_snapshot=NULL,admin_note='Walk-in, AB12 CDE' WHERE id=$1",
      [id, ADMIN.id],
    );
    await pool.query("UPDATE garage_config SET contact_address='1 Garage Road'");
    const deposit = await transaction(id, 'DEPOSIT', 600);
    answers.set(id + ':DEPOSIT', session(id, 'SUCCEEDED'));
    assert.deepEqual(await reconcile(), RESOLVED);
    assert.equal((await bookingRow(id)).status, 'CONFIRMED');
    assert.equal(
      tokenCrypto.decryptToken((await transactionRow(deposit)).token),
      'tok_never_shown_66',
    );
    const invoice = await pool.query(
      'SELECT customer_name_snapshot,billing_address_snapshot FROM invoice',
    );
    assert.deepEqual(invoice.rows, [
      { customer_name_snapshot: 'Garage', billing_address_snapshot: '1 Garage Road' },
    ]);
    await assertAllSystem();
  });
  test('Succeeded, slot still free: CONFIRMED with its invoice (F/C-6.2, TR-02)', async () => {
    const id = await booking();
    const deposit = await transaction(id, 'DEPOSIT', 600);
    answers.set(`${id}:DEPOSIT`, session(id, 'SUCCEEDED'));
    assert.deepEqual(await reconcile(), RESOLVED);
    const row = await bookingRow(id);
    assert.equal(row.status, 'CONFIRMED');
    assert.equal(row.balance_status, 'DEPOSIT_PAID');
    const paid = await transactionRow(deposit);
    assert.equal(paid.status, 'SUCCEEDED');
    assert.equal(tokenCrypto.decryptToken(paid.token), 'tok_never_shown_66');
    assert.deepEqual(await documents(), [{ document_type: 'INVOICE', amount_pence: 600 }]);
    assert.deepEqual(gateway.refunds, []);
    await assertAllSystem();
  });

  test('Succeeded, slot gone: EXPIRED and refunded in full, and no card token is kept', async () => {
    const id = await booking();
    const deposit = await transaction(id, 'DEPOSIT', 600);
    await pool.query(
      `INSERT INTO technician_unavailability (technician_id, start_at, end_at, category, created_by)
       VALUES ($1, '2099-01-05T00:00:00Z', '2099-01-06T00:00:00Z', 'OTHER', $2)`,
      [TECH, ADMIN.id],
    );
    answers.set(`${id}:DEPOSIT`, session(id, 'SUCCEEDED'));
    assert.deepEqual(await reconcile(), RESOLVED);
    assert.equal((await bookingRow(id)).status, 'EXPIRED');
    assert.deepEqual(
      gateway.refunds.map((r) => [r.type, r.amountPence]),
      [['DEPOSIT_REFUND', 600]],
    );
    assert.equal((await transactionRow(deposit)).token, null);
    await assertAllSystem();
  });

  test('Succeeded, but the vehicle was archived meanwhile, as account deletion does: refunded', async () => {
    const id = await booking();
    await transaction(id, 'DEPOSIT', 600);
    await pool.query('UPDATE vehicle SET archived_at = now() WHERE id = $1', [CAR]);
    answers.set(`${id}:DEPOSIT`, session(id, 'SUCCEEDED'));
    assert.deepEqual(await reconcile(), RESOLVED);
    assert.equal((await bookingRow(id)).status, 'EXPIRED');
    assert.equal(gateway.refunds.length, 1);
  });

  for (const [name, status, code] of [
    ['declined', 'FAILED', 'CARD_DECLINED'],
    ['card page expired', 'EXPIRED', 'CHECKOUT_EXPIRED'],
    ['cancelled', 'CANCELLED', 'CHECKOUT_CANCELLED'],
    ['never received by the gateway', null, 'CHECKOUT_NOT_FOUND'],
  ]) {
    test(`${name}: the deposit is FAILED and the booking EXPIRED (TR-03)`, async () => {
      const id = await booking();
      const deposit = await transaction(id, 'DEPOSIT', 600);
      if (status) answers.set(`${id}:DEPOSIT`, session(id, status));
      assert.deepEqual(await reconcile(), RESOLVED);
      assert.equal((await bookingRow(id)).status, 'EXPIRED');
      const row = await transactionRow(deposit);
      assert.deepEqual([row.status, row.last_error_code], ['FAILED', code]);
      assert.deepEqual(await documents(), []);
      await assertAllSystem();
    });
  }

  test('the card page is still open, or belongs to another booking: left PENDING', async () => {
    const id = await booking();
    const deposit = await transaction(id, 'DEPOSIT', 600);
    for (const answer of [session(id, 'OPEN'), session(randomUUID(), 'SUCCEEDED')]) {
      answers.set(`${id}:DEPOSIT`, answer);
      assert.deepEqual(await reconcile(), WAITING);
    }
    assert.equal((await transactionRow(deposit)).status, 'PENDING');
    assert.equal((await bookingRow(id)).status, 'PENDING_PAYMENT');
  });

  test('two runs at once settle it once', async () => {
    const id = await booking();
    await transaction(id, 'DEPOSIT', 600);
    answers.set(`${id}:DEPOSIT`, session(id, 'SUCCEEDED'));
    await Promise.all([reconcile(), reconcile()]);
    assert.equal((await bookingRow(id)).status, 'CONFIRMED');
    assert.equal((await documents()).length, 1);
    assert.deepEqual(gateway.refunds, []);
  });
});

describe('T-66 / F/C-8: balances', () => {
  async function completed() {
    const id = await booking({ status: 'COMPLETED', balanceStatus: 'DEPOSIT_PAID' });
    await paidDeposit(id);
    return { id, balance: await transaction(id, 'BALANCE', 5400) };
  }

  test('Succeeded: SETTLED with the balance invoice (F/C-4)', async () => {
    const { id, balance } = await completed();
    answers.set(`${id}:BALANCE`, {
      status: 'SUCCEEDED',
      chargeRef: 'ch_balance_66',
      amountPence: 5400,
    });
    assert.deepEqual(await reconcile(), RESOLVED);
    assert.equal((await bookingRow(id)).balance_status, 'SETTLED');
    assert.equal((await transactionRow(balance)).status, 'SUCCEEDED');
    assert.deepEqual(await documents(), [
      { document_type: 'INVOICE', amount_pence: 600 },
      { document_type: 'INVOICE', amount_pence: 5400 },
    ]);
    await assertAllSystem();
  });

  for (const [name, answer, code] of [
    ['declined', { status: 'FAILED', failureCode: 'card_declined' }, 'BALANCE_CHARGE_FAILED'],
    ['never received by the gateway', null, 'NOT_FOUND'],
  ]) {
    test(`${name}: OUTSTANDING, for manual settlement (F/C-4.1)`, async () => {
      const { id, balance } = await completed();
      if (answer) answers.set(`${id}:BALANCE`, answer);
      assert.deepEqual(await reconcile(), RESOLVED);
      const row = await bookingRow(id);
      assert.deepEqual([row.status, row.balance_status], ['COMPLETED', 'OUTSTANDING']);
      assert.equal((await transactionRow(balance)).last_error_code, code);
      assert.equal((await payments.listOutstandingBalances(ADMIN)).length, 1);
      await assertAllSystem();
    });
  }

  test('a different amount is never accepted: left PENDING', async () => {
    const { id, balance } = await completed();
    answers.set(`${id}:BALANCE`, { status: 'SUCCEEDED', chargeRef: 'ch_x_66xxx', amountPence: 1 });
    assert.deepEqual(await reconcile(), WAITING);
    assert.equal((await transactionRow(balance)).status, 'PENDING');
  });
});

describe('T-66 / F/C-8, BR-28: refunds', () => {
  async function refunding(type, sequence) {
    const id = await booking({
      status: type === 'SERVICE_REFUND' ? 'NO_SHOW' : 'CUSTOMER_CANCELLED',
      balanceStatus: 'DEPOSIT_PAID',
    });
    const deposit = await paidDeposit(id);
    return { id, refund: await transaction(id, type, 300, { sequence, refunds: deposit }) };
  }

  for (const [type, sequence] of [
    ['DEPOSIT_REFUND', undefined],
    ['SERVICE_REFUND', 2],
  ]) {
    test(`${type} succeeded: recorded with its credit note`, async () => {
      const { id, refund } = await refunding(type, sequence);
      const key = createIdempotencyKey(id, type, sequence);
      answers.set(key, { status: 'SUCCEEDED', refundRef: 'rf_found_66', amountPence: 300 });
      assert.deepEqual(await reconcile(), RESOLVED);
      assert.deepEqual(gateway.lookups, [key]);
      assert.equal((await transactionRow(refund)).status, 'SUCCEEDED');
      assert.deepEqual((await documents())[1], { document_type: 'CREDIT_NOTE', amount_pence: 300 });
      assert.deepEqual(gateway.refunds, [], 'a lookup, not a second refund');
      await assertAllSystem();
    });
  }

  for (const [name, answer, code] of [
    ['failed', { status: 'FAILED', failureCode: 'refund_failed' }, 'REFUND_FAILED'],
    ['never received by the gateway', null, 'NOT_FOUND'],
  ]) {
    test(`${name}: joins the failed refunds queue and is not sent again`, async () => {
      const { id, refund } = await refunding('DEPOSIT_REFUND');
      if (answer) answers.set(`${id}:DEPOSIT_REFUND`, answer);
      assert.deepEqual(await reconcile(), RESOLVED);
      assert.equal((await transactionRow(refund)).last_error_code, code);
      assert.deepEqual(
        (await payments.listFailedRefunds(ADMIN)).map((r) => r.id),
        [refund],
      );
      assert.deepEqual(gateway.refunds, []);
    });
  }

  describe('recordExternalRefund', () => {
    async function failedRefund(type = 'DEPOSIT_REFUND', sequence) {
      const { id, refund } = await refunding(type, sequence);
      await pool.query(
        `UPDATE payment_transaction SET status = 'FAILED', reason = 'Garage closed' WHERE id = $1`,
        [refund],
      );
      return { id, refund };
    }
    const record = (id, externalReference = 'BACS-0066', actor = ADMIN) =>
      payments.recordExternalRefund(id, { externalReference }, actor);
    const replacements = async () =>
      (
        await pool.query(
          `SELECT id, booking_id, type, status, amount_pence, idempotency_key, gateway_tx_ref,
                  replaces_transaction_id, external_reference, processed_by, reason
           FROM payment_transaction WHERE replaces_transaction_id IS NOT NULL`,
        )
      ).rows;

    test('a new row with no key replaces the failed one, which leaves the queue', async () => {
      const { id, refund } = await failedRefund('SERVICE_REFUND', 1);
      const result = await record(refund, '  BACS-0066 ');
      assert.equal(result.amountPence, 300);
      assert.match(result.creditNoteNumber, /^CN-\d{6}$/);
      const [{ id: replacementId, ...row }, ...rest] = await replacements();
      assert.deepEqual(rest, []);
      assert.deepEqual(row, {
        booking_id: id,
        type: 'SERVICE_REFUND',
        status: 'SUCCEEDED',
        amount_pence: 300,
        idempotency_key: null,
        gateway_tx_ref: null,
        replaces_transaction_id: refund,
        external_reference: 'BACS-0066',
        processed_by: ADMIN.id,
        reason: 'Garage closed',
      });
      assert.deepEqual(await payments.listFailedRefunds(ADMIN), []);
      assert.equal((await transactionRow(refund)).status, 'FAILED', 'BR-29: the history stays');
      const event = await one(
        `SELECT actor_user_id, entity_id, details FROM audit_event
         WHERE action = 'EXTERNAL_REFUND_RECORDED'`,
      );
      assert.equal(event.actor_user_id, ADMIN.id);
      assert.equal(event.entity_id, replacementId);
      assert.deepEqual(event.details, {
        type: 'SERVICE_REFUND',
        amountPence: 300,
        replaces: refund,
      });
      // BR-27: it counts once against what can still be refunded.
      assert.equal((await payments.goodwillAccount(id, ADMIN)).refundablePence, 300);
    });

    test('EC-41: a refunded late payment had no invoice, so there is no credit note', async () => {
      const { refund } = await failedRefund();
      await pool.query('DELETE FROM invoice');
      assert.deepEqual(await record(refund), { amountPence: 300, creditNoteNumber: null });
    });

    test('ERD G-3: only once, even when two admins record it together', async () => {
      const { refund } = await failedRefund();
      const both = await Promise.allSettled([record(refund, 'A'), record(refund, 'B')]);
      assert.deepEqual(both.map((r) => r.status).sort(), ['fulfilled', 'rejected']);
      assert.ok(both.find((r) => r.status === 'rejected').reason instanceof ConflictError);
      assert.equal((await replacements()).length, 1);
    });

    test('a refund that did not fail is 409; a charge or an unknown ID is 404', async () => {
      const { id, refund } = await refunding('DEPOSIT_REFUND');
      await assert.rejects(record(refund), ConflictError);
      const deposit = await one(
        `SELECT id FROM payment_transaction WHERE booking_id = $1 AND type = 'DEPOSIT'`,
        [id],
      );
      for (const bad of [deposit.id, randomUUID(), "1' OR '1'='1", undefined]) {
        await assert.rejects(record(bad), NotFoundError);
      }
    });

    test('a missing reference is 400', async () => {
      const { refund } = await failedRefund();
      for (const bad of ['', '   ', 'x'.repeat(101), null]) {
        await assert.rejects(record(refund, bad), ValidationError);
      }
      assert.deepEqual(await replacements(), []);
    });

    test('MS-BK-09 [Sec]: garage admin only (403)', async () => {
      const { refund } = await failedRefund();
      for (const role of ['TECH_ADMIN', 'TECHNICIAN', 'CUSTOMER', 'SUPER_ADMIN']) {
        await assert.rejects(record(refund, 'x', { id: randomUUID(), role }), ForbiddenError);
      }
      await assert.rejects(record(refund, 'x', null), ForbiddenError);
      assert.deepEqual(await replacements(), []);
    });
  });
});

describe('T-66: when things go wrong', () => {
  test('the gateway is down: the run stops after one lookup and everything stays PENDING', async () => {
    const first = await booking();
    await transaction(first, 'DEPOSIT', 600, { minutesAgo: 20 });
    const second = await booking();
    await transaction(second, 'DEPOSIT', 600);
    answers.set(`${first}:DEPOSIT`, new GatewayError('GATEWAY_TIMEOUT'));
    assert.deepEqual(await reconcile(), { resolved: 0, waiting: 2, failed: 0 });
    assert.equal(gateway.lookups.length, 1);
    assert.equal((await bookingRow(second)).status, 'PENDING_PAYMENT');
  });

  test('one payment that fails is logged without details and does not hold up the next', async (t) => {
    const log = t.mock.method(console, 'error', () => {});
    const bad = await booking();
    const deposit = await transaction(bad, 'DEPOSIT', 600, { minutesAgo: 20 });
    const good = await booking();
    await transaction(good, 'DEPOSIT', 600);
    answers.set(`${bad}:DEPOSIT`, session(bad, 'SUCCEEDED', { amountPence: 1 }));
    answers.set(`${good}:DEPOSIT`, session(good, 'SUCCEEDED'));
    assert.deepEqual(await reconcile(), { resolved: 1, waiting: 0, failed: 1 });
    assert.equal((await transactionRow(deposit)).status, 'PENDING');
    assert.equal((await bookingRow(good)).status, 'CONFIRMED');
    assert.deepEqual(log.mock.calls[0].arguments, [
      `Reconciliation: transaction ${deposit} failed (Error)`,
    ]);
  });

  test('an answer the app cannot read does not hold up the next', async () => {
    const odd = await booking();
    await transaction(odd, 'DEPOSIT', 600, { minutesAgo: 20 });
    const good = await booking();
    await transaction(good, 'DEPOSIT', 600);
    answers.set(`${odd}:DEPOSIT`, new GatewayError('GATEWAY_PROTOCOL_ERROR'));
    answers.set(`${good}:DEPOSIT`, session(good, 'SUCCEEDED'));
    assert.deepEqual(await reconcile(), { resolved: 1, waiting: 1, failed: 0 });
  });
});
