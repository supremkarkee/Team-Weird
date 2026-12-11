// Runs against the test database: DATABASE_URL must point at it (never the dev database).
// Uses a TEMP table, so it needs no schema rights (NFR-SEC-14) and leaves nothing behind.
// Tests run one at a time, so the pool keeps reusing its single idle connection.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { pool, query, withTransaction, closePool } from '../src/shared/db.js';

before(() => query('CREATE TEMP TABLE t14_probe (n int)'));
after(() => closePool());

async function count() {
  const { rows } = await query('SELECT count(*)::int AS n FROM t14_probe');
  return rows[0].n;
}

test('withTransaction commits when the callback resolves', async () => {
  const out = await withTransaction(async (c) => {
    await c.query('INSERT INTO t14_probe (n) VALUES ($1)', [1]);
    return 'done';
  });
  assert.equal(out, 'done');
  assert.equal(await count(), 1);
});

test('withTransaction rolls back and rethrows the original error', async () => {
  const boom = new Error('boom');
  await assert.rejects(
    withTransaction(async (c) => {
      await c.query('INSERT INTO t14_probe (n) VALUES ($1)', [2]);
      throw boom;
    }),
    (err) => err === boom,
  );
  assert.equal(await count(), 1); // still only the committed row
});

test('the client goes back to the pool', async () => {
  await withTransaction(async () => {});
  assert.equal(pool.totalCount, 1);
  assert.equal(pool.idleCount, 1);
});
