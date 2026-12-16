import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  poundsToPence,
  assertPence,
  formatPence,
  splitDeposit,
  hasChargeableDeposit,
  MAX_PENCE,
} from '../src/shared/money.js';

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

test('BR-19: the deposit is rounded half-up and the balance is the rest', () => {
  for (const [price, percent, depositPence, balancePence] of [
    [5000, 10, 500, 4500],
    [7999, 10, 800, 7199], // EC-16: 799.9p
    [5, 10, 1, 4], // exactly 0.5p rounds up
    [4, 10, 0, 4], // 0.4p rounds down
    [50, 99, 50, 0], // 49.5p rounds up to the whole price
    [5000, 0, 0, 5000],
    [5000, 100, 5000, 0],
    [MAX_PENCE, 99, 2126008811, 21474836],
  ]) {
    assert.deepEqual(
      splitDeposit(price, percent),
      { depositPence, balancePence },
      `${percent}% of ${price}p`,
    );
  }
});

test('BR-19: deposit and balance always add up to the price', () => {
  for (let price = 1; price <= 300; price += 1) {
    for (let percent = 0; percent <= 100; percent += 1) {
      const { depositPence, balancePence } = splitDeposit(price, percent);
      assert.equal(depositPence + balancePence, price);
      assert.ok(depositPence >= 0 && balancePence >= 0);
    }
  }
});

test('BR-19: invalid prices and percentages are refused', () => {
  for (const price of [0, -1, 1.5, '5000', null, MAX_PENCE + 1]) {
    assert.throws(() => splitDeposit(price, 10), RangeError, String(price));
  }
  for (const percent of [-1, 101, 10.5, '10', null, undefined, NaN]) {
    assert.throws(() => splitDeposit(5000, percent), RangeError, String(percent));
  }
});

test('EC-26: a deposit or balance of 0p is not chargeable', () => {
  for (const [price, percent, expected] of [
    [5000, 10, true],
    [4, 10, false], // deposit 0p
    [5, 10, true], // deposit 1p
    [50, 99, false], // balance 0p
    [51, 99, true], // balance 1p
    [5000, 0, false],
    [5000, 100, false],
    [1, 50, false], // 1p cannot be split into two payments
    [2, 50, true],
  ]) {
    assert.equal(hasChargeableDeposit(price, percent), expected, `${percent}% of ${price}p`);
  }
});
