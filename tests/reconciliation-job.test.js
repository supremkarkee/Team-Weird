// T-66: the reconciliation job runs on the sweep's timer code (tests/scheduled-sweep.test.js).
import assert from 'node:assert/strict';
import { test } from 'node:test';

import { startReconciliation } from '../src/jobs/reconciliation.js';

test('T-66 / F/C-8: runs every minute; a failed run is logged without its error', async (t) => {
  const log = t.mock.method(console, 'error', () => {});
  let tick;
  let runs = 0;
  const job = startReconciliation({
    sweep: async () => {
      runs += 1;
      throw new Error('secret detail');
    },
    schedule: (fn, ms) => {
      assert.equal(ms, 60_000);
      tick = fn;
      return {};
    },
    cancel: () => {},
  });
  await tick();
  await tick();
  assert.equal(runs, 2);
  assert.match(log.mock.calls[0].arguments[0], /^Payment reconciliation failed/);
  assert.equal(JSON.stringify(log.mock.calls[0].arguments).includes('secret detail'), false);
  job.stop();
  await tick();
  assert.equal(runs, 2);
});
