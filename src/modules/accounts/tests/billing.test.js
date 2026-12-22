// T-41, BR-48: billing details on the customer profile. Real PostgreSQL; every fixture
// lives in a transaction that is rolled back.
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { after, before, test } from 'node:test';

import { closePool, pool, withTransaction } from '../../../shared/db.js';
import { getBillingDetails, saveBillingAddress } from '../index.js';

before(async () => {
  const { rows } = await pool.query('SELECT current_database() AS name');
  assert.equal(rows[0].name, 'garage_test');
});

after(() => closePool());

async function withCustomer(check) {
  const rollback = new Error('roll back');
  const id = randomUUID();
  try {
    await withTransaction(async (db) => {
      await db.query(
        `INSERT INTO app_user (id, email, role) VALUES ($1::uuid, $1::text || '@test.invalid', 'CUSTOMER')`,
        [id],
      );
      await db.query(
        `INSERT INTO customer_profile (user_id, full_name, phone_number) VALUES ($1, 'Tess Billing', '+447700900001')`,
        [id],
      );
      await check(db, id);
      throw rollback;
    });
  } catch (err) {
    if (err !== rollback) throw err;
  }
}

test('BR-48: a new customer has a name and no billing address yet', async () => {
  await withCustomer(async (db, id) => {
    assert.deepEqual(await getBillingDetails(id, { db }), {
      fullName: 'Tess Billing',
      billingAddress: null,
    });
  });
});

test('BR-48: the address saved at checkout is there next time', async () => {
  await withCustomer(async (db, id) => {
    await saveBillingAddress(id, '1 High Street, Leeds LS1 1AA', { db });
    assert.equal(
      (await getBillingDetails(id, { db })).billingAddress,
      '1 High Street, Leeds LS1 1AA',
    );
  });
});

test('an unknown customer has no billing details, and saving for one fails', async () => {
  await withCustomer(async (db) => {
    assert.equal(await getBillingDetails(randomUUID(), { db }), undefined);
    await assert.rejects(
      saveBillingAddress(randomUUID(), 'Anywhere', { db }),
      /No customer profile/,
    );
  });
});
