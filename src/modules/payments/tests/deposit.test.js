// T-41: the deposit's money side (US-BK-03, F/C-1; BR-17, BR-18, BR-22; ERD §5), with a
// fake gateway and real PostgreSQL in a schema of this file's own.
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
const own = await createOwnSchema('t41_pay', TABLES, {
  sequences: ['invoice_number_seq', 'credit_note_number_seq'],
});

const { pool, withTransaction } = await import('../../../shared/db.js');
const payments = await import('../index.js');
const { createTokenCrypto } = await import('../crypto.js');
const { GatewayError } = await import('../gateway-client.js');

/** Synthetic card token: never real, and never shown outside payments. */
const TOKEN = 'tok_synthetic_test_token';
const tokenCrypto = createTokenCrypto({ tokenEncryptionKey: 'ab'.repeat(32) });
const ACTOR = Object.freeze({ id: '00000000-0000-4000-8000-0000000041c1', role: 'CUSTOMER' });
const SNAPSHOT = Object.freeze({
  customerName: 'Tess Payer',
  billingAddress: '1 High Street, Leeds LS1 1AA',
  registration: 'T41 PAY',
  serviceName: 'Full service',
});

/** A fake gateway: one session per booking, whose status the test sets. */
function fakeGateway({ verify = true, sessionStatus = 'SUCCEEDED', reference, unreachable } = {}) {
  const calls = [];
  const sessions = new Map();
  return {
    calls,
    verifyReturn: () => verify,
    async createCheckoutSession(input) {
      calls.push(['createCheckoutSession', input]);
      if (unreachable) throw new GatewayError('GATEWAY_TIMEOUT');
      if (!sessions.has(input.bookingId))
        sessions.set(input.bookingId, `cs_${sessions.size}x1234567`);
      return {
        id: sessions.get(input.bookingId),
        url: `http://pay.localhost/${sessions.get(input.bookingId)}`,
      };
    },
    async getCheckoutSession(id) {
      calls.push(['getCheckoutSession', id]);
      if (unreachable) throw new GatewayError('GATEWAY_TIMEOUT');
      return {
        id,
        status: sessionStatus,
        amountPence: 600,
        reference: reference ?? this.bookingId,
        chargeRef: `ch_${(reference ?? this.bookingId).slice(0, 8)}x`,
        token: TOKEN,
      };
    },
  };
}

before(async () => {
  const { rows } = await pool.query(`SELECT current_setting('search_path') AS path`);
  assert.equal(rows[0].path, own.schema);
});

after(async () => {
  await pool.end();
  await own.drop();
});

let bookingId;
beforeEach(async () => {
  await pool.query(`TRUNCATE ${TABLES.join(', ')}`);
  // The booking row itself is the bookings module's; a bare one is enough here.
  bookingId = randomUUID();
  await pool.query(
    `INSERT INTO booking (id, created_by, service_type_id, service_name_snapshot,
       duration_minutes_snapshot, price_pence_snapshot, deposit_pence, balance_pence,
       admin_note, day, start_at, end_at, bay_number, technician_id, status)
     VALUES ($1, $2, $3, 'Full service', 60, 6000, 600, 5400, 'test', '2099-01-05',
       '2099-01-05T09:00:00Z', '2099-01-05T10:00:00Z', 1, $2, 'PENDING_PAYMENT')`,
    [bookingId, ACTOR.id, randomUUID()],
  );
});

const deps = (gateway) => ({ gateway, tokenCrypto });
const returnInput = (overrides = {}) => ({
  bookingId,
  sessionId: 'cs_0x1234567',
  status: 'succeeded',
  timestamp: '1',
  signature: 'a'.repeat(64),
  actor: ACTOR,
  ...overrides,
});

async function start() {
  return withTransaction((db) =>
    payments.startDeposit({ bookingId, amountPence: 600, actor: ACTOR }, { db }),
  );
}

async function transactions() {
  const { rows } = await pool.query(
    `SELECT type, status, amount_pence, idempotency_key, gateway_tx_ref,
            gateway_payment_token_encrypted AS token
     FROM payment_transaction ORDER BY created_at`,
  );
  return rows;
}

describe('T-41 / BR-17, BR-18: starting the deposit', () => {
  test('BR-18: a PENDING DEPOSIT row first, keyed booking + DEPOSIT, and audited', async () => {
    const { status } = await start();
    assert.equal(status, 'PENDING');
    const [row] = await transactions();
    assert.equal(row.type, 'DEPOSIT');
    assert.equal(row.amount_pence, 600);
    assert.equal(row.idempotency_key, `${bookingId}:DEPOSIT`);
    const { rows } = await pool.query(`SELECT action, to_state FROM audit_event`);
    assert.deepEqual(rows, [{ action: 'TRANSACTION_STARTED', to_state: 'PENDING' }]);
  });

  test('US-BK-03 AC5 [Sec], BR-17: starting twice gives the same row and the same card page', async () => {
    const first = await start();
    const second = await start();
    assert.equal(second.transactionId, first.transactionId);
    assert.equal((await transactions()).length, 1);

    const gateway = fakeGateway();
    const a = await payments.openDepositCheckout(
      { bookingId, amountPence: 600, returnUrl: 'http://app.localhost/r' },
      { deps: deps(gateway) },
    );
    const b = await payments.openDepositCheckout(
      { bookingId, amountPence: 600, returnUrl: 'http://app.localhost/r' },
      { deps: deps(gateway) },
    );
    assert.equal(a.url, b.url);
  });

  test('BR-18: starting outside a transaction is refused', async () => {
    await assert.rejects(
      payments.startDeposit({ bookingId, amountPence: 600 }, { db: pool }),
      /needs the client from withTransaction/,
    );
  });
});

describe('T-41 / F/C-1: the return from the card page', () => {
  test('US-BK-03 AC1, BR-22: a success records the charge, encrypts the token and issues the invoice', async () => {
    await start();
    const gateway = fakeGateway();
    gateway.bookingId = bookingId;
    const result = await payments.readDepositReturn(returnInput(), { deps: deps(gateway) });
    assert.equal(result.outcome, 'SUCCEEDED');
    assert.equal(JSON.stringify(result).includes(TOKEN), false, 'the token never leaves payments');

    const { invoiceNumber } = await withTransaction((db) =>
      result.settle(db, { invoice: SNAPSHOT }),
    );
    assert.match(invoiceNumber, /^INV-\d{6}$/);

    const [row] = await transactions();
    assert.equal(row.status, 'SUCCEEDED');
    assert.equal(row.gateway_tx_ref, `ch_${bookingId.slice(0, 8)}x`);
    assert.notEqual(row.token, TOKEN, 'BR-22: stored encrypted');
    assert.equal(tokenCrypto.decryptToken(row.token), TOKEN);

    const { rows: invoices } = await pool.query(
      `SELECT document_type, customer_name_snapshot, billing_address_snapshot,
              registration_snapshot, service_name_snapshot, amount_pence FROM invoice`,
    );
    assert.deepEqual(invoices, [
      {
        document_type: 'INVOICE',
        customer_name_snapshot: 'Tess Payer',
        billing_address_snapshot: '1 High Street, Leeds LS1 1AA',
        registration_snapshot: 'T41 PAY',
        service_name_snapshot: 'Full service',
        amount_pence: 600,
      },
    ]);
    assert.deepEqual(await payments.depositState(bookingId), {
      status: 'SUCCEEDED',
      invoiceNumber,
    });
  });

  test('BR-17: settling twice (a repeated return) records once and keeps one invoice', async () => {
    await start();
    const gateway = fakeGateway();
    gateway.bookingId = bookingId;
    const first = await payments.readDepositReturn(returnInput(), { deps: deps(gateway) });
    const a = await withTransaction((db) => first.settle(db, { invoice: SNAPSHOT }));
    const again = await payments.readDepositReturn(returnInput(), { deps: deps(gateway) });
    const b = await withTransaction((db) => again.settle(db, { invoice: SNAPSHOT }));
    assert.equal(b.invoiceNumber, a.invoiceNumber);
    const { rows } = await pool.query(`SELECT count(*)::int AS n FROM invoice`);
    assert.equal(rows[0].n, 1);
  });

  test('F/C-6.2: settling without snapshots records the charge but issues no invoice yet', async () => {
    await start();
    const gateway = fakeGateway();
    gateway.bookingId = bookingId;
    const result = await payments.readDepositReturn(returnInput(), { deps: deps(gateway) });
    assert.deepEqual(await withTransaction((db) => result.settle(db)), { invoiceNumber: null });
    assert.equal((await transactions())[0].status, 'SUCCEEDED');
  });

  for (const [sessionStatus, reason] of [
    ['FAILED', 'CARD_DECLINED'],
    ['CANCELLED', 'CHECKOUT_CANCELLED'],
    ['EXPIRED', 'CHECKOUT_EXPIRED'],
  ]) {
    test(`US-BK-03 AC2, EC-38: ${sessionStatus} on the card page records a FAILED deposit`, async () => {
      await start();
      const gateway = fakeGateway({ sessionStatus });
      gateway.bookingId = bookingId;
      const result = await payments.readDepositReturn(returnInput(), { deps: deps(gateway) });
      assert.deepEqual([result.outcome, result.reason], ['FAILED', reason]);
      await withTransaction((db) => result.fail(db));
      await withTransaction((db) => result.fail(db)); // twice is harmless
      assert.equal((await transactions())[0].status, 'FAILED');
      const { rows } = await pool.query(`SELECT action FROM audit_event ORDER BY occurred_at`);
      assert.deepEqual(
        rows.map((r) => r.action),
        ['TRANSACTION_STARTED', 'TRANSACTION_FAILED'],
      );
    });
  }

  test('US-BK-03 [Sec]: a forged return signature is INVALID, and the gateway is not asked', async () => {
    await start();
    const gateway = fakeGateway({ verify: false });
    const result = await payments.readDepositReturn(returnInput(), { deps: deps(gateway) });
    assert.equal(result.outcome, 'INVALID');
    assert.deepEqual(gateway.calls, []);
  });

  test("US-BK-03 [Sec]: a signed return for another booking's session is INVALID", async () => {
    await start();
    const gateway = fakeGateway({ reference: randomUUID() });
    const result = await payments.readDepositReturn(returnInput(), { deps: deps(gateway) });
    assert.equal(result.outcome, 'INVALID');
  });

  test('F/C-8: an unreachable gateway is UNKNOWN, and the deposit stays PENDING', async () => {
    await start();
    const gateway = fakeGateway({ unreachable: true });
    const result = await payments.readDepositReturn(returnInput(), { deps: deps(gateway) });
    assert.equal(result.outcome, 'UNKNOWN');
    assert.equal((await transactions())[0].status, 'PENDING');
  });

  test('a session still OPEN is PENDING', async () => {
    await start();
    const gateway = fakeGateway({ sessionStatus: 'OPEN' });
    gateway.bookingId = bookingId;
    const result = await payments.readDepositReturn(returnInput(), { deps: deps(gateway) });
    assert.equal(result.outcome, 'PENDING');
  });

  test('ERD §5: invoice numbers run INV-000001, INV-000002 across bookings', async () => {
    const numbers = [];
    for (let i = 0; i < 2; i += 1) {
      if (i > 0) {
        bookingId = randomUUID();
        await pool.query(
          `INSERT INTO booking (id, created_by, service_type_id, service_name_snapshot,
             duration_minutes_snapshot, price_pence_snapshot, deposit_pence, balance_pence,
             admin_note, day, start_at, end_at, bay_number, technician_id, status)
           VALUES ($1, $2, $3, 'Full service', 60, 6000, 600, 5400, 'test', '2099-01-06',
             '2099-01-06T09:00:00Z', '2099-01-06T10:00:00Z', 1, $2, 'PENDING_PAYMENT')`,
          [bookingId, ACTOR.id, randomUUID()],
        );
      }
      await start();
      const gateway = fakeGateway();
      gateway.bookingId = bookingId;
      const result = await payments.readDepositReturn(returnInput(), { deps: deps(gateway) });
      numbers.push(
        (await withTransaction((db) => result.settle(db, { invoice: SNAPSHOT }))).invoiceNumber,
      );
    }
    const [a, b] = numbers.map((n) => Number(n.slice(4)));
    assert.equal(b, a + 1);
  });
});
