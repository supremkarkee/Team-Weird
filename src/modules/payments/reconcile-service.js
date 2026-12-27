// T-66: what happened to a payment whose answer never arrived (F/C-8, CFG-16), behind
// payments/index.js. It asks the gateway by idempotency key and never sends a payment again.
import { config } from '../../config/index.js';
import { pool } from '../../shared/db.js';

import { chargeSource } from './balance-repository.js';
import { outcomeRecorder } from './balance-service.js';
import { createIdempotencyKey, GatewayError } from './gateway-client.js';
import * as repo from './repository.js';
import { dependencies, depositResult, recordRefund } from './service.js';

/** @see index.js for the contract */
export function listUnresolvedPayments() {
  return repo.listPendingLongerThan(config.reconcileAfterMinutes, pool);
}

/** @see index.js for the contract */
export async function lookUpPayment({ transactionId }, { deps } = {}) {
  const transaction = await repo.findTransaction(transactionId, pool);
  if (transaction?.status !== 'PENDING') return { outcome: 'UNKNOWN' }; // settled just now
  const { gateway, tokenCrypto } = dependencies(deps);

  let found;
  try {
    found = await gateway.lookupRequest({
      bookingId: transaction.bookingId,
      type: transaction.type,
      ...(transaction.sequence && { sequence: transaction.sequence }),
    });
  } catch (err) {
    if (!(err instanceof GatewayError) || err.code === 'GATEWAY_IN_TRANSACTION') throw err;
    const down = ['GATEWAY_TIMEOUT', 'GATEWAY_NETWORK_ERROR'].includes(err.code);
    return { outcome: down ? 'UNREACHABLE' : 'UNKNOWN' };
  }
  const answer = found?.result;

  if (transaction.type === 'DEPOSIT') {
    // Never received: the card page was never opened, so nothing was charged.
    const session = answer ?? { reference: transaction.bookingId, status: 'NOT_FOUND' };
    const result = depositResult(session, { bookingId: transaction.bookingId, tokenCrypto });
    return result.outcome === 'INVALID' ? { outcome: 'UNKNOWN' } : result;
  }
  if (answer?.status === 'SUCCEEDED' && answer.amountPence !== transaction.amountPence) {
    return { outcome: 'UNKNOWN' }; // not the payment we recorded: leave it for a person
  }
  return transaction.type === 'BALANCE'
    ? balanceResult(transaction, answer)
    : refundResult(transaction, answer);
}

async function balanceResult(transaction, answer) {
  if (answer?.status === 'SUCCEEDED') {
    if (typeof answer.chargeRef !== 'string') return { outcome: 'UNKNOWN' };
    const source = await chargeSource(createIdempotencyKey(transaction.bookingId, 'DEPOSIT'), pool);
    if (!source?.invoice) throw new Error('The booking has no deposit invoice to copy');
    const outcome = { status: 'SUCCEEDED', reference: answer.chargeRef };
    return { outcome: 'SUCCEEDED', record: outcomeRecorder(transaction, outcome, source.invoice) };
  }
  if (answer && answer.status !== 'FAILED') return { outcome: 'UNKNOWN' };
  const outcome = { status: 'FAILED', errorCode: answer ? 'BALANCE_CHARGE_FAILED' : 'NOT_FOUND' };
  return { outcome: 'FAILED', record: outcomeRecorder(transaction, outcome, null) };
}

async function refundResult(transaction, answer) {
  if (answer && !['SUCCEEDED', 'FAILED'].includes(answer.status)) return { outcome: 'UNKNOWN' };
  if (answer?.status === 'SUCCEEDED' && typeof answer.refundRef !== 'string') {
    return { outcome: 'UNKNOWN' };
  }
  const { outcome } = await recordRefund(
    transaction,
    answer ?? { status: 'FAILED', failureCode: 'not_found' },
  );
  return { outcome };
}
