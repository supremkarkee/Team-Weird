import assert from 'node:assert/strict';
import { test } from 'node:test';
import { startScheduledSweep } from '../src/jobs/scheduled-sweep.js';

function scheduler(options = {}) {
  let tick;
  let cancelled = 0;
  let unreferenced = 0;
  const timer = {
    unref() {
      unreferenced += 1;
    },
  };
  const controller = startScheduledSweep({
    ...options,
    schedule(callback, interval) {
      assert.equal(interval, 60_000);
      tick = callback;
      return timer;
    },
    cancel(value) {
      assert.equal(value, timer);
      cancelled += 1;
    },
  });
  return {
    ...controller,
    tick: () => tick(),
    cancelled: () => cancelled,
    unreferenced: () => unreferenced,
  };
}

test('T-65.4 / F/C-6.1: schedule once per minute without an import-time or immediate sweep', async () => {
  let runs = 0;
  const s = scheduler({
    sweep: async () => {
      runs += 1;
    },
  });
  assert.equal(runs, 0);
  assert.equal(s.unreferenced(), 1);
  await s.tick();
  await s.tick();
  assert.equal(runs, 2);
});

test('T-65.4: a slow sweep never overlaps the next tick in this process', async () => {
  let release;
  const gate = new Promise((resolve) => {
    release = resolve;
  });
  let runs = 0;
  const s = scheduler({
    sweep: async () => {
      runs += 1;
      await gate;
    },
  });
  const running = s.tick();
  await s.tick();
  assert.equal(runs, 1);
  release();
  await running;
  await s.tick();
  assert.equal(runs, 2);
});

test('T-65.4: report failure and allow the following minute to run', async () => {
  const errors = [];
  const failure = new Error('synthetic failure');
  let runs = 0;
  const s = scheduler({
    sweep: async () => {
      runs += 1;
      if (runs === 1) throw failure;
    },
    onError: (error) => errors.push(error),
  });
  await s.tick();
  await s.tick();
  assert.deepEqual(errors, [failure]);
  assert.equal(runs, 2);
});

test('T-65.4: stopping cancels the timer once and prevents subsequent ticks', async () => {
  let runs = 0;
  const s = scheduler({
    sweep: async () => {
      runs += 1;
    },
  });
  s.stop();
  s.stop();
  await s.tick();
  assert.equal(s.cancelled(), 1);
  assert.equal(runs, 0);
});

test('T-65.4: stopping allows an already running transaction to finish', async () => {
  let finish;
  const pending = new Promise((resolve) => {
    finish = resolve;
  });
  let completed = false;
  const s = scheduler({
    sweep: async () => {
      await pending;
      completed = true;
    },
  });
  const running = s.tick();
  s.stop();
  assert.equal(completed, false);
  finish();
  await running;
  assert.equal(completed, true);
});
