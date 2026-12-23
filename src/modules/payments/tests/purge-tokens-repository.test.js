import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { test } from 'node:test';
import { purgeCustomerTokens } from '../repository.js';

test('US-ACC-03 AC2 [Sec]: the purge parameterises the customer and returns no token data', async () => {
  const customerId = randomUUID();
  const calls = [];
  const db = {
    async query(text, values) {
      calls.push({ text, values });
      return { rowCount: 2, rows: [{ token: 'synthetic-value-must-not-be-returned' }] };
    },
  };
  assert.equal(await purgeCustomerTokens(customerId, db), undefined);
  assert.equal(calls.length, 1);
  assert.deepEqual(calls[0].values, [customerId]);
  assert.equal(calls[0].text.includes(customerId), false);
  assert.match(calls[0].text, /b\.customer_id = \$1/);
  assert.match(calls[0].text, /t\.type = 'DEPOSIT'/);
  assert.doesNotMatch(calls[0].text, /RETURNING|BEGIN|COMMIT|ROLLBACK/i);
});

test('US-ACC-03 AC2: database errors propagate so the caller can roll back deletion', async () => {
  const failure = new Error('Synthetic database failure');
  const db = {
    query: async () => {
      throw failure;
    },
  };
  await assert.rejects(purgeCustomerTokens(randomUUID(), db), (error) => error === failure);
});
