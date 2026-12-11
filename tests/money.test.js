import { test } from 'node:test';
import assert from 'node:assert/strict';
import { poundsToPence, assertPence, formatPence, MAX_PENCE } from '../src/shared/money.js';

test('poundsToPence converts exactly', () => {
  assert.equal(poundsToPence('12.50'), 1250);
  assert.equal(poundsToPence('£12.50'), 1250);
  assert.equal(poundsToPence('£1,200.50'), 120050);
  assert.equal(poundsToPence('1200'), 120000);
  assert.equal(poundsToPence('12.5'), 1250);
  assert.equal(poundsToPence('0.01'), 1);
  // Float traps: 0.29 * 100 and 4.35 * 100 are wrong with floats. 1.005 is rejected below.
  assert.equal(poundsToPence('0.29'), 29);
  assert.equal(poundsToPence('4.35'), 435);
});

test('poundsToPence rejects zero and out-of-range amounts', () => {
  for (const v of ['0', '£0.00', '0.0']) {
    assert.throws(() => poundsToPence(v), RangeError, v);
  }
  assert.equal(poundsToPence('21474836.47'), MAX_PENCE);
  assert.throws(() => poundsToPence('21474836.48'), RangeError);
  assert.throws(() => poundsToPence('1'.repeat(40)), RangeError);
});

test('poundsToPence rejects bad formats', () => {
  for (const v of [
    '-5',
    '12.505',
    '1.005',
    '12,50',
    '1,20.00',
    '$12',
    '12.',
    '.50',
    '',
    ' 12',
    '012.50',
    '1e3',
    '£',
  ]) {
    assert.throws(() => poundsToPence(v), TypeError, JSON.stringify(v));
  }
});

test('poundsToPence rejects non-strings', () => {
  for (const v of [12.5, 1250, null, undefined, {}, 10n]) {
    assert.throws(() => poundsToPence(v), TypeError);
  }
});

test('assertPence', () => {
  assert.equal(assertPence(1), 1);
  assert.equal(assertPence(MAX_PENCE), MAX_PENCE);
  assert.throws(() => assertPence(0), RangeError);
  assert.equal(assertPence(0, { allowZero: true }), 0);
  for (const v of [-1, 1.5, MAX_PENCE + 1, NaN, '100', null]) {
    assert.throws(() => assertPence(v), RangeError, String(v));
  }
});

test('formatPence', () => {
  assert.equal(formatPence(120050), '£1,200.50');
  assert.equal(formatPence(0), '£0.00');
  assert.equal(formatPence(5), '£0.05');
  assert.equal(formatPence(100), '£1.00');
  assert.equal(formatPence(MAX_PENCE), '£21,474,836.47');
  assert.throws(() => formatPence(-1), RangeError);
  assert.throws(() => formatPence(12.5), RangeError);
});
