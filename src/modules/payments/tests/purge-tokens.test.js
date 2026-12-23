// US-ACC-03 AC2/3: real PostgreSQL in an empty schema of this file's own.
// Fixtures are synthetic and every test rolls its writes back. The copied tables
// use the project's existing test helper; no public/customer data is read.
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { after, before, test } from 'node:test';
import { createOwnSchema } from '../../bookings/tests/helpers/own-schema.js';

const own = await createOwnSchema('acc03_purge', ['booking', 'payment_transaction', 'invoice']);
const { pool, withTransaction } = await import('../../../shared/db.js');
const { purgeTokensForCustomer } = await import('../index.js');
const { ValidationError } = await import('../../../shared/errors.js');

before(async () => {
  const { rows } = await pool.query("SELECT current_setting('search_path') AS path");
  assert.equal(rows[0].path, own.schema);
});

after(async () => {
  await pool.end();
  await own.drop();
});

async function fixture(db) {
  const customerId = randomUUID();
  const otherCustomerId = randomUUID();
  const adminId = randomUUID();
  const bookings = [];
  // Like the existing deposit tests, bare booking rows suffice in the copied
  // schema. Two belong to this customer, one to another, one is an admin booking.
  for (const owner of [customerId, customerId, otherCustomerId, null]) {
    const bookingId = randomUUID();
    bookings.push(bookingId);
    await db.query(
      `INSERT INTO booking (id, created_by, customer_id, vehicle_id, registration_snapshot,
         admin_note, service_type_id, service_name_snapshot, duration_minutes_snapshot,
         price_pence_snapshot, deposit_pence, balance_pence, day, start_at, end_at,
         bay_number, technician_id, status)
       VALUES ($1, $2, $3, $4, $5, $6, $7, 'Synthetic service', 60, 10000, 1000, 9000,
         '2099-01-05', '2099-01-05T09:00:00Z', '2099-01-05T10:00:00Z', 1, $8, 'COMPLETED')`,
      [
        bookingId,
        owner ?? adminId,
        owner,
        owner ? randomUUID() : null,
        owner ? 'ACC03A' : null,
        owner ? null : 'Synthetic admin booking',
        randomUUID(),
        adminId,
      ],
    );
  }

  const expectedTokens = new Map();
  const targetDepositIds = new Set();
  async function transaction(bookingId, type, token, status = 'SUCCEEDED', refundsId = null) {
    const id = randomUUID();
    await db.query(
      `INSERT INTO payment_transaction (id, booking_id, type, status, amount_pence,
         idempotency_key, gateway_tx_ref, gateway_payment_token_encrypted,
         refunds_transaction_id, external_reference, processed_by)
       VALUES ($1, $2, $3, $4, 100, $5, $6, $7, $8, $9, $10)`,
      [
        id,
        bookingId,
        type,
        status,
        type === 'MANUAL_SETTLEMENT' ? null : `synthetic:${id}`,
        type === 'MANUAL_SETTLEMENT' ? null : `synthetic-ref:${id}`,
        token,
        refundsId,
        type === 'MANUAL_SETTLEMENT' ? 'synthetic-counter-payment' : null,
        type === 'MANUAL_SETTLEMENT' ? adminId : null,
      ],
    );
    expectedTokens.set(id, token);
    if (bookings.slice(0, 2).includes(bookingId) && type === 'DEPOSIT') targetDepositIds.add(id);
    return id;
  }

  const deposit = await transaction(bookings[0], 'DEPOSIT', 'synthetic-ciphertext-a1');
  await transaction(bookings[1], 'DEPOSIT', 'synthetic-ciphertext-a2', 'FAILED');
  await transaction(bookings[1], 'DEPOSIT', 'synthetic-ciphertext-a3', 'PENDING');
  await transaction(bookings[0], 'DEPOSIT', null);
  const otherDeposit = await transaction(bookings[2], 'DEPOSIT', 'synthetic-ciphertext-b');
  await transaction(bookings[3], 'DEPOSIT', 'synthetic-ciphertext-admin');
  const balance = await transaction(bookings[0], 'BALANCE', null);
  await transaction(bookings[0], 'MANUAL_SETTLEMENT', null);
  const refund = await transaction(bookings[0], 'DEPOSIT_REFUND', null, 'SUCCEEDED', deposit);
  await transaction(bookings[0], 'SERVICE_REFUND', null, 'SUCCEEDED', balance);

  for (const [transactionId, bookingId, type] of [
    [deposit, bookings[0], 'INVOICE'],
    [otherDeposit, bookings[2], 'INVOICE'],
    [refund, bookings[0], 'CREDIT_NOTE'],
  ]) {
    await db.query(
      `INSERT INTO invoice (invoice_number, document_type, transaction_id, booking_id,
         customer_name_snapshot, billing_address_snapshot, service_name_snapshot, amount_pence)
       VALUES ($1, $2, $3, $4, 'Synthetic Customer', 'Synthetic Address', 'Synthetic service', 100)`,
      [`synthetic-${randomUUID()}`, type, transactionId, bookingId],
    );
  }
  return { customerId, otherCustomerId, otherDeposit, expectedTokens, targetDepositIds };
}

async function tokens(db) {
  const { rows } = await db.query(
    'SELECT id, gateway_payment_token_encrypted AS token FROM payment_transaction ORDER BY id',
  );
  return new Map(rows.map((row) => [row.id, row.token]));
}

async function history(db) {
  const bookings = await db.query('SELECT to_jsonb(b) AS value FROM booking b ORDER BY id');
  const transactions = await db.query(
    "SELECT to_jsonb(t) - 'gateway_payment_token_encrypted' AS value FROM payment_transaction t ORDER BY id",
  );
  const invoices = await db.query('SELECT to_jsonb(i) AS value FROM invoice i ORDER BY id');
  return { bookings: bookings.rows, transactions: transactions.rows, invoices: invoices.rows };
}

async function withFixture(run) {
  const rollback = new Error('Roll back synthetic fixtures');
  try {
    await withTransaction(async (db) => {
      const data = await fixture(db);
      await run(db, data);
      throw rollback;
    });
  } catch (error) {
    if (error !== rollback) throw error;
  }
  const { rows } = await pool.query('SELECT count(*)::int AS count FROM payment_transaction');
  assert.equal(rows[0].count, 0, 'Test transactions must not survive rollback');
}

test("US-ACC-03 AC2 [Sec]: only the selected customer's DEPOSIT tokens are cleared", async () => {
  await withFixture(async (db, data) => {
    const before = await history(db);
    assert.equal(await purgeTokensForCustomer(data.customerId, { db }), undefined);
    const remaining = await tokens(db);
    for (const [id, token] of data.expectedTokens) {
      assert.equal(remaining.get(id), data.targetDepositIds.has(id) ? null : token);
    }
    assert.deepEqual(
      await history(db),
      before,
      'Bookings, payments and invoices must be preserved',
    );
  });
});

test('US-ACC-03 AC2: a second purge is a no-op', async () => {
  await withFixture(async (db, { customerId }) => {
    await purgeTokensForCustomer(customerId, { db });
    const afterOnce = await tokens(db);
    const preserved = await history(db);
    await purgeTokensForCustomer(customerId, { db });
    assert.deepEqual(await tokens(db), afterOnce);
    assert.deepEqual(await history(db), preserved);
  });
});

test('US-ACC-03 AC2 [Sec]: selecting the other customer preserves the first customer', async () => {
  await withFixture(async (db, data) => {
    await purgeTokensForCustomer(data.otherCustomerId, { db });
    const remaining = await tokens(db);
    for (const [id, token] of data.expectedTokens) {
      assert.equal(remaining.get(id), id === data.otherDeposit ? null : token);
    }
  });
});

test('US-ACC-03 AC2: a customer with no bookings changes nothing', async () => {
  await withFixture(async (db) => {
    const before = await tokens(db);
    await purgeTokensForCustomer(randomUUID(), { db });
    assert.deepEqual(await tokens(db), before);
  });
});

test('US-ACC-03 AC2: the caller can roll back the purge with its deletion transaction', async () => {
  await withFixture(async (db, { customerId }) => {
    const before = await tokens(db);
    await db.query('SAVEPOINT before_deletion');
    await purgeTokensForCustomer(customerId, { db });
    assert.notDeepEqual(await tokens(db), before);
    await db.query('ROLLBACK TO SAVEPOINT before_deletion');
    assert.deepEqual(await tokens(db), before);
  });
});

test('US-ACC-03 AC2 [Sec]: a missing transaction is refused before SQL', async () => {
  let calls = 0;
  const db = {
    query: async () => {
      calls += 1;
    },
  };
  await assert.rejects(purgeTokensForCustomer(randomUUID(), { db }), TypeError);
  assert.equal(calls, 0);
  await assert.rejects(purgeTokensForCustomer(randomUUID(), {}), TypeError);
});

test('US-ACC-03 AC2 [Sec]: malformed customer IDs cannot reach the purge query', async () => {
  await withFixture(async (db) => {
    const before = await tokens(db);
    for (const id of [undefined, null, '', 'not-a-uuid', "' OR 1=1 --", 42]) {
      await assert.rejects(purgeTokensForCustomer(id, { db }), ValidationError);
    }
    assert.deepEqual(await tokens(db), before);
  });
});
