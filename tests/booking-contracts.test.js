import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { test } from 'node:test';
import * as payments from '../src/modules/payments/index.js';

test('T-21.1: the public payments interface keeps gateway and token crypto internal', () => {
  // T-41 adds the deposit and deposit-refund functions, T-96 the money lists, T-53 the refund's
  // state for W-17, T-55 a booking's account for W-16, T-64 the garage admin's money actions, T-66
  // reconciliation and external refunds; the gateway client and token crypto stay internal.
  assert.deepEqual(Object.keys(payments).sort(), [
    'bookingAccount',
    'depositRefundState',
    'depositState',
    'gatewayStatus',
    'goodwillAccount',
    'listFailedRefunds',
    'listInvoicesForBooking',
    'listOutstandingBalances',
    'listTransactions',
    'listUnresolvedPayments',
    'lookUpPayment',
    'openDepositCheckout',
    'purgeTokensForCustomer',
    'readDepositReturn',
    'recordExternalRefund',
    'refundGoodwill',
    'sendDepositRefund',
    'settleManually',
    'startBalance',
    'startDeposit',
    'startDepositRefund',
  ]);
});

test('T-22.1: every published function imports without app configuration or dependencies', () => {
  const bookingUrl = new URL('../src/modules/bookings/index.js', import.meta.url).href;
  const paymentUrl = new URL('../src/modules/payments/index.js', import.meta.url).href;
  const script = `
    import {
      find, get, reassign, reschedule, cancelAsAdmin, markNoShow,
      flagForReassignment, hasActiveBookingForVehicle,
      hasActiveBookingsAffecting, customerBlockers, runScheduledSweep,
    } from ${JSON.stringify(bookingUrl)};
    import { purgeTokensForCustomer } from ${JSON.stringify(paymentUrl)};
    for (const fn of [
      find, get, reassign, reschedule, cancelAsAdmin, markNoShow,
      flagForReassignment, hasActiveBookingForVehicle,
      hasActiveBookingsAffecting, customerBlockers, runScheduledSweep, purgeTokensForCustomer,
    ]) {
      if (typeof fn !== 'function') throw new Error('Missing public function');
    }
  `;
  const child = spawnSync(process.execPath, ['--input-type=module', '-e', script], {
    env: {},
    encoding: 'utf8',
    timeout: 10000,
  });
  assert.ifError(child.error);
  assert.equal(child.status, 0, child.stderr);
  assert.equal(child.stdout, '');
  assert.equal(child.stderr, '');
});

// All T-22.1 contracts are now implemented. Database behaviour is covered by
// their owning modules, including payments/tests/purge-tokens.test.js.
