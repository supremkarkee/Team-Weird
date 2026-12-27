// T-66: apply the gateway's answer to payments whose outcome was lost (F/C-8). Payments does the
// lookup; the booking changes happen here, with the code the original flows use. No user is
// involved, so every audit event has actor SYSTEM.
import * as garage from '../garage/index.js';
import * as payments from '../payments/index.js';

import { recordBalanceResult } from './completion-service.js';
import * as repo from './repository.js';
import { applyDepositResult } from './service.js';

/** @see index.js for the contract */
export async function reconcilePayments({ paymentDeps } = {}) {
  const result = { resolved: 0, waiting: 0, failed: 0 };
  const unresolved = await payments.listUnresolvedPayments();

  for (const [i, payment] of unresolved.entries()) {
    try {
      const outcome = await reconcile(payment, paymentDeps);
      if (outcome === 'UNREACHABLE') {
        // The gateway is down: asking about the others would only wait for it again.
        result.waiting += unresolved.length - i;
        break;
      }
      result[outcome === 'RESOLVED' ? 'resolved' : 'waiting'] += 1;
    } catch (err) {
      // One that fails must not hold up the others. NFR-SEC-13: no raw error text.
      result.failed += 1;
      console.error(`Reconciliation: transaction ${payment.transactionId} failed (${err.name})`);
    }
  }
  return result;
}

/** @returns {Promise<'RESOLVED' | 'WAITING' | 'UNREACHABLE'>} */
async function reconcile({ transactionId, bookingId, type }, paymentDeps) {
  const result = await payments.lookUpPayment({ transactionId }, { deps: paymentDeps });
  if (result.outcome === 'UNREACHABLE') return 'UNREACHABLE';
  if (!['SUCCEEDED', 'FAILED'].includes(result.outcome)) return 'WAITING';

  if (type === 'DEPOSIT') {
    const customerId = await repo.findCustomerId(bookingId);
    // Admin bookings (BR-46) have no customer; T-70 adds their checkout and its settling.
    if (!customerId) return 'WAITING';
    const { timeZone } = await garage.getSettings();
    const hold = await repo.findCustomerHold(bookingId, customerId, timeZone);
    await applyDepositResult(hold, result, { customerId, paymentDeps });
  } else if (type === 'BALANCE') {
    await recordBalanceResult(bookingId, result);
  }
  return 'RESOLVED'; // refunds were recorded by the lookup
}
