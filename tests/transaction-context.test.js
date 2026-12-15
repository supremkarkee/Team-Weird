import assert from 'node:assert/strict';
import { test } from 'node:test';
import { isInTransaction, runInTransaction } from '../src/shared/transaction-context.js';

test('BR-18: the transaction flag survives awaits and clears after success', async () => {
  assert.equal(isInTransaction(), false);
  await runInTransaction(async () => {
    assert.equal(isInTransaction(), true);
    await Promise.resolve();
    assert.equal(isInTransaction(), true);
  });
  assert.equal(isInTransaction(), false);
});

test('BR-18: a failed transaction clears its flag', async () => {
  const failure = new Error('Synthetic transaction failure');
  await assert.rejects(
    runInTransaction(async () => {
      throw failure;
    }),
    (error) => error === failure,
  );
  assert.equal(isInTransaction(), false);
});

test('BR-18: a concurrent independent request is not marked as transactional', async () => {
  let release;
  let entered;
  const gate = new Promise((resolve) => {
    release = resolve;
  });
  const ready = new Promise((resolve) => {
    entered = resolve;
  });
  const transaction = runInTransaction(async () => {
    entered();
    await gate;
    assert.equal(isInTransaction(), true);
  });
  await ready;
  assert.equal(isInTransaction(), false);
  release();
  await transaction;
});

test('BR-18: finishing an inner scope does not hide an active outer transaction', async () => {
  await runInTransaction(async () => {
    await runInTransaction(async () => assert.equal(isInTransaction(), true));
    assert.equal(isInTransaction(), true);
  });
  assert.equal(isInTransaction(), false);
});

test('BR-18: detached callbacks do not retain a closed transaction flag', async () => {
  let release;
  let detached;
  const gate = new Promise((resolve) => {
    release = resolve;
  });
  await runInTransaction(async () => {
    detached = gate.then(() => isInTransaction());
  });
  release();
  assert.equal(await detached, false);
});
