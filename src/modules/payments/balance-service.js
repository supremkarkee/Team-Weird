// T-57.3: payment operations for completion. No gateway or decrypted token leaves payments.
import { config } from '../../config/index.js';
import * as audit from '../../shared/audit.js';
import { pool } from '../../shared/db.js';
import { isInTransaction } from '../../shared/transaction-context.js';
import { createTokenCrypto } from './crypto.js';
import { createGatewayClient, createIdempotencyKey, GatewayError } from './gateway-client.js';
import * as balanceRepo from './balance-repository.js';
import * as repo from './repository.js';

let defaults;
function dependencies(deps) {
  if (deps) return deps;
  defaults ??= {
    gateway: createGatewayClient(config),
    tokenCrypto: createTokenCrypto(config),
  };
  return defaults;
}
function requireTransaction(db) {
  if (!db || typeof db.query !== 'function' || !isInTransaction()) {
    throw new TypeError('Balance records need the client from withTransaction()');
  }
}
const actorFields = (actor) =>
  actor
    ? {
        actorType: 'USER',
        actorUserId: actor.id,
        actorRoleSnapshot: actor.role,
      }
    : { actorType: 'SYSTEM' };

export function outcomeRecorder(transaction, outcome, invoice, actor, requestId) {
  return async (db) => {
    requireTransaction(db);
    if (!(await balanceRepo.recordBalance(transaction.id, outcome, db))) {
      const existing = await repo.findTransaction(transaction.id, db);
      if (!existing || existing.type !== 'BALANCE')
        throw new Error('The balance transaction is unavailable');
      return existing.status;
    }
    await audit.record(
      {
        ...actorFields(actor),
        action: outcome.status === 'SUCCEEDED' ? 'TRANSACTION_SUCCEEDED' : 'TRANSACTION_FAILED',
        entityType: 'PAYMENT_TRANSACTION',
        entityId: transaction.id,
        fromState: 'PENDING',
        toState: outcome.status,
        reason: outcome.errorCode ?? 'BALANCE',
        requestId,
      },
      db,
    );
    if (outcome.status === 'SUCCEEDED') {
      const issued = await repo.insertInvoice('INVOICE', transaction.id, invoice, db);
      await audit.record(
        {
          ...actorFields(actor),
          action: 'INVOICE_ISSUED',
          entityType: 'INVOICE',
          entityId: issued.id,
          reason: 'INVOICE',
          requestId,
        },
        db,
      );
    }
    return outcome.status;
  };
}

async function charge(transactionId, actor, requestId, deps) {
  const transaction = await repo.findTransaction(transactionId, pool);
  if (!transaction || transaction.type !== 'BALANCE' || transaction.status !== 'PENDING') {
    throw new Error('A new pending balance transaction is required');
  }
  const source = await balanceRepo.chargeSource(
    createIdempotencyKey(transaction.bookingId, 'DEPOSIT'),
    pool,
  );
  const failed = (errorCode) => ({
    outcome: 'FAILED',
    record: outcomeRecorder(transaction, { status: 'FAILED', errorCode }, null, actor, requestId),
  });
  if (!source?.tokenEncrypted) return failed('TOKEN_UNAVAILABLE');
  if (!source.invoice) return failed('INVOICE_UNAVAILABLE');
  let gateway;
  let token;
  try {
    const configured = dependencies(deps);
    gateway = configured.gateway;
    token = configured.tokenCrypto.decryptToken(source.tokenEncrypted);
  } catch {
    // Nothing has been sent. Never expose a token or configuration error to the caller.
    return failed('TOKEN_UNAVAILABLE');
  }
  let result;
  try {
    result = await gateway.charge({
      bookingId: transaction.bookingId,
      amountPence: transaction.amountPence,
      token,
    });
  } catch (error) {
    const refused =
      error instanceof GatewayError &&
      error.code === 'GATEWAY_HTTP_ERROR' &&
      [400, 401, 404, 422].includes(error.httpStatus);
    return refused ? failed('CHARGE_REFUSED') : { outcome: 'UNKNOWN' };
  }
  if (result?.status === 'FAILED') return failed('BALANCE_CHARGE_FAILED');
  if (
    result?.status !== 'SUCCEEDED' ||
    result.amountPence !== transaction.amountPence ||
    typeof result.chargeRef !== 'string' ||
    result.chargeRef.length === 0
  ) {
    return { outcome: 'UNKNOWN' };
  }
  return {
    outcome: 'SUCCEEDED',
    record: outcomeRecorder(
      transaction,
      {
        status: 'SUCCEEDED',
        reference: result.chargeRef,
      },
      source.invoice,
      actor,
      requestId,
    ),
  };
}

/**
 * F/C-4 step 1: persist one PENDING BALANCE in the caller's completion transaction.
 * Only the newly inserted row gets a send capability. A repeated start cannot resend it;
 * the capability itself memoises its attempt, including timeouts (BR-17, F/C-8).
 * @param {{bookingId: string, amountPence: number, actor?: object, requestId?: string}} input Server-owned amount.
 * @param {{db: object}} options Completion transaction client.
 * @returns {Promise<object>} Transaction ID/status and send capability, never card data.
 */
export async function startBalance({ bookingId, amountPence, actor, requestId }, { db }) {
  requireTransaction(db);
  if (!Number.isSafeInteger(amountPence) || amountPence <= 0)
    throw new TypeError('A positive balance is required');
  const key = createIdempotencyKey(bookingId, 'BALANCE');
  const pending = await balanceRepo.insertPendingBalance({ bookingId, amountPence, key }, db);
  if (!pending.created) return { transactionId: pending.id, status: pending.status, send: null };
  await audit.record(
    {
      ...actorFields(actor),
      action: 'TRANSACTION_STARTED',
      entityType: 'PAYMENT_TRANSACTION',
      entityId: pending.id,
      toState: 'PENDING',
      reason: 'BALANCE',
      requestId,
    },
    db,
  );
  let attempt;
  return {
    transactionId: pending.id,
    status: pending.status,
    send({ deps } = {}) {
      if (isInTransaction()) throw new GatewayError('GATEWAY_IN_TRANSACTION');
      attempt ??= charge(pending.id, actor, requestId, deps);
      return attempt;
    },
  };
}
