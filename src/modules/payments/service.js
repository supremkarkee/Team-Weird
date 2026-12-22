// T-41: the deposit (US-BK-03, F/C-1) and the deposit refund (F/C-2.1, F/C-2.2), behind
// payments/index.js. Bookings owns the booking's state; this file owns the money rows,
// the gateway calls and the invoices. index.js imports it on first use, so importing the
// payments interface still loads no configuration.
//
// BR-18: a PENDING row first (inside the caller's transaction), then the gateway call
// (outside any transaction), then the outcome (inside the caller's next transaction).
// BR-22: the card token is encrypted before it is stored, and never leaves this module.
import { config } from '../../config/index.js';
import * as audit from '../../shared/audit.js';
import { isInTransaction } from '../../shared/transaction-context.js';

import { createTokenCrypto } from './crypto.js';
import { createGatewayClient, createIdempotencyKey, GatewayError } from './gateway-client.js';
import * as repo from './repository.js';

let defaults;
/** The real gateway and token crypto from config, made on first use; tests pass their own. */
function dependencies(deps) {
  if (deps) return deps;
  defaults ??= { gateway: createGatewayClient(config), tokenCrypto: createTokenCrypto(config) };
  return defaults;
}

function requireTransaction(db, name) {
  if (!db || typeof db.query !== 'function' || !isInTransaction()) {
    throw new TypeError(`payments.${name} needs the client from withTransaction()`);
  }
}

const actorFields = (actor) =>
  actor
    ? { actorType: 'USER', actorUserId: actor.id, actorRoleSnapshot: actor.role }
    : { actorType: 'SYSTEM' };

/**
 * F/C-1 step 1, inside the caller's checkout transaction: the PENDING DEPOSIT row. Calling
 * it again for the same booking returns the same row (BR-17).
 * @returns {Promise<{ transactionId: string, status: 'PENDING' | 'SUCCEEDED' | 'FAILED' }>}
 */
export async function startDeposit({ bookingId, amountPence, actor, requestId }, { db }) {
  requireTransaction(db, 'startDeposit');
  const key = createIdempotencyKey(bookingId, 'DEPOSIT');
  const { transaction, created } = await repo.insertPendingDeposit(bookingId, amountPence, key, db);
  if (created) {
    await audit.record(
      {
        ...actorFields(actor),
        action: 'TRANSACTION_STARTED',
        entityType: 'PAYMENT_TRANSACTION',
        entityId: transaction.id,
        toState: 'PENDING',
        reason: 'DEPOSIT',
        requestId,
      },
      db,
    );
  }
  return { transactionId: transaction.id, status: transaction.status };
}

/**
 * F/C-1 step 2, outside any transaction: the gateway's card page for this deposit. The same
 * booking always gets the same session (key booking + DEPOSIT), so asking twice is safe.
 * @returns {Promise<{ url: string }>}
 * @throws {GatewayError} the gateway could not be reached; nothing was charged
 */
export async function openDepositCheckout({ bookingId, amountPence, returnUrl }, { deps } = {}) {
  const { gateway } = dependencies(deps);
  const session = await gateway.createCheckoutSession({
    bookingId,
    amountPence,
    returnUrl,
    reference: bookingId,
  });
  return { url: session.url };
}

/**
 * F/C-1 step 3: the browser came back from the card page. A valid signature only lets us
 * ask the gateway; its server-to-server answer decides (gateway/README.md).
 *
 * The result never carries the token. For a success it carries `settle(db, { invoice })`,
 * to run in the caller's confirm transaction; for a failure, `fail(db)`.
 *
 * @param {{ bookingId: string, sessionId: string, status: string, timestamp: string,
 *   signature: string, actor?: object, requestId?: string }} input
 * @returns {Promise<{ outcome: 'INVALID' | 'UNKNOWN' | 'PENDING' | 'SUCCEEDED' | 'FAILED',
 *   reason?: string, settle?: Function, fail?: Function }>}
 */
export async function readDepositReturn(input, { deps } = {}) {
  const { gateway, tokenCrypto } = dependencies(deps);
  const { bookingId, sessionId, status, timestamp, signature, actor, requestId } = input;
  if (!gateway.verifyReturn({ sessionId, status, timestamp, signature })) {
    return { outcome: 'INVALID' };
  }

  let session;
  try {
    session = await gateway.getCheckoutSession(sessionId);
  } catch (err) {
    if (err instanceof GatewayError) return { outcome: 'UNKNOWN' }; // F/C-8 looks it up later
    throw err;
  }
  // A signed return for another booking's session is not this booking's payment.
  if (session.reference !== bookingId) return { outcome: 'INVALID' };
  if (session.status === 'OPEN') return { outcome: 'PENDING' };

  const event = (action, toState, reason) => ({
    ...actorFields(actor),
    action,
    entityType: 'PAYMENT_TRANSACTION',
    fromState: 'PENDING',
    toState,
    reason,
    requestId,
  });

  if (session.status === 'SUCCEEDED') {
    return {
      outcome: 'SUCCEEDED',
      /**
       * Record the charge; with `invoice` snapshots, also issue the deposit invoice.
       * Safe to run twice: a deposit already recorded is left as it is.
       * @returns {Promise<{ invoiceNumber: string | null }>}
       */
      settle: async (db, { invoice } = {}) => {
        requireTransaction(db, 'settle');
        const deposit = await repo.findDeposit(bookingId, db, { lock: true });
        if (!deposit || deposit.amountPence !== session.amountPence) {
          throw new Error('The gateway session does not match this booking’s deposit');
        }
        if (deposit.status === 'PENDING') {
          const stored = tokenCrypto.encryptToken(session.token);
          await repo.markDepositSucceeded(deposit.id, session.chargeRef, stored, db);
          await audit.record(
            { ...event('TRANSACTION_SUCCEEDED', 'SUCCEEDED', 'DEPOSIT'), entityId: deposit.id },
            db,
          );
        } else if (deposit.status !== 'SUCCEEDED') {
          throw new Error('A deposit recorded as failed was charged; leave it to F/C-8');
        }
        if (!invoice || deposit.invoiceNumber) return { invoiceNumber: deposit.invoiceNumber };
        return issueInvoice('INVOICE', deposit.id, invoice, { db, actor, requestId });
      },
    };
  }

  // FAILED, CANCELLED or EXPIRED: nothing was charged (EC-38).
  const reason = session.status === 'FAILED' ? 'CARD_DECLINED' : `CHECKOUT_${session.status}`;
  return {
    outcome: 'FAILED',
    reason,
    /** Record the failure. Safe to run twice. */
    fail: async (db) => {
      requireTransaction(db, 'fail');
      const deposit = await repo.findDeposit(bookingId, db, { lock: true });
      if (deposit && (await repo.markFailed(deposit.id, reason, db))) {
        await audit.record(
          { ...event('TRANSACTION_FAILED', 'FAILED', reason), entityId: deposit.id },
          db,
        );
      }
    },
  };
}

/**
 * W-13, W-14: where the booking's deposit stands.
 * @returns {Promise<{ status: 'NONE' | 'PENDING' | 'SUCCEEDED' | 'FAILED',
 *   invoiceNumber: string | null }>}
 */
export async function depositState(bookingId, { db } = {}) {
  db ??= (await import('../../shared/db.js')).pool;
  const deposit = await repo.findDeposit(bookingId, db);
  return {
    status: deposit?.status ?? 'NONE',
    invoiceNumber: deposit?.invoiceNumber ?? null,
  };
}

/**
 * ERD §5: an invoice or credit note for a successful transaction, numbered and audited.
 * @param {'INVOICE' | 'CREDIT_NOTE'} documentType
 */
async function issueInvoice(documentType, transactionId, snapshot, { db, actor, requestId }) {
  const issued = await repo.insertInvoice(documentType, transactionId, snapshot, db);
  await audit.record(
    {
      ...actorFields(actor),
      action: 'INVOICE_ISSUED',
      entityType: 'INVOICE',
      entityId: issued.id,
      reason: documentType,
      requestId,
    },
    db,
  );
  return { invoiceNumber: issued.invoiceNumber };
}
