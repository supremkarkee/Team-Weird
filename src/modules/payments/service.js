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
import { validate } from '../../shared/validate.js';

import { createTokenCrypto } from './crypto.js';
import { createGatewayClient, createIdempotencyKey, GatewayError } from './gateway-client.js';
import * as repo from './repository.js';
import { customerIdSchema } from './validation.js';

let defaults;
/** The real gateway and token crypto from config, made on first use; tests pass their own. */
export function dependencies(deps) {
  if (deps) return deps;
  defaults ??= { gateway: createGatewayClient(config), tokenCrypto: createTokenCrypto(config) };
  return defaults;
}

function requireTransaction(db, name) {
  if (!db || typeof db.query !== 'function' || !isInTransaction()) {
    throw new TypeError(`payments.${name} needs the client from withTransaction()`);
  }
}

/**
 * US-ACC-03 AC2/3, ERD Section 5: remove stored tokens during account deletion,
 * preserving booking, payment and invoice history. T-50 owns authorisation,
 * password reauthentication, BR-41 blockers and the enclosing deletion transaction.
 * @param {string} customerId Customer UUID from the trusted account service.
 * @param {{ db: Pick<import('pg').PoolClient, 'query'> }} options Existing deletion transaction.
 * @returns {Promise<void>} No tokens or row data are returned.
 */
export async function purgeTokensForCustomer(customerId, { db }) {
  requireTransaction(db, 'purgeTokensForCustomer');
  const id = validate(customerIdSchema, customerId);
  await repo.purgeCustomerTokens(id, db);
}

export const actorFields = (actor) =>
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
  return depositResult(session, { bookingId, actor, requestId, tokenCrypto });
}

/** What a card page's state means for the booking's deposit (F/C-1 step 3, F/C-8). */
export function depositResult(session, { bookingId, actor, requestId, tokenCrypto }) {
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
          // No invoice: the booking is not going ahead, so nothing will ever be charged to this
          // card again and its token is not kept. The account may even be gone (US-ACC-03).
          const stored = invoice ? tokenCrypto.encryptToken(session.token) : null;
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
 * W-17: where the booking's deposit refund stands.
 * @returns {Promise<{ status: 'NONE' | 'PENDING' | 'SUCCEEDED' | 'FAILED',
 *   amountPence: number | null, creditNoteNumber: string | null }>}
 */
export async function depositRefundState(bookingId, { db } = {}) {
  db ??= (await import('../../shared/db.js')).pool;
  const refund = await repo.findDepositRefund(bookingId, db);
  return {
    status: refund?.status ?? 'NONE',
    amountPence: refund?.amountPence ?? null,
    creditNoteNumber: refund?.creditNoteNumber ?? null,
  };
}

/**
 * W-16, US-BK-08 AC1: a booking's totals and its invoices and credit notes in full.
 * @returns {Promise<{ paidPence: number, refundedPence: number, refundPendingPence: number,
 *   documents: object[] }>}
 */
export async function bookingAccount(bookingId, { db } = {}) {
  db ??= (await import('../../shared/db.js')).pool;
  const totals = await repo.moneyTotals(bookingId, db);
  return { ...totals, documents: await repo.documentsForBooking(bookingId, db) };
}

/**
 * ERD §5: an invoice or credit note for a successful transaction, numbered and audited.
 * @param {'INVOICE' | 'CREDIT_NOTE'} documentType
 */
export async function issueInvoice(
  documentType,
  transactionId,
  snapshot,
  { db, actor, requestId },
) {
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

/**
 * F/C-2.1, F/C-2.2 step 1, inside the caller's cancel transaction: the PENDING
 * DEPOSIT_REFUND row, for `percent` of the deposit rounded to the penny. Asking again for
 * the same booking returns the same row (BR-17: key booking + DEPOSIT_REFUND).
 * `reason` and the staff member are kept for admin refunds only (ERD §5).
 * @param {{ bookingId: string, percent?: number, reason?: string,
 *   actor?: { id: string, role: string }, requestId?: string }} input
 * @returns {Promise<{ transactionId: string, status: string, amountPence: number } | null>}
 *   null when the booking has no paid deposit to refund.
 */
export async function startDepositRefund(
  { bookingId, percent = 100, reason, actor, requestId },
  { db },
) {
  requireTransaction(db, 'startDepositRefund');
  if (!Number.isInteger(percent) || percent < 1 || percent > 100) {
    throw new TypeError('A refund is a whole percentage from 1 to 100');
  }
  const deposit = await repo.findDeposit(bookingId, db, { lock: true });
  if (deposit?.status !== 'SUCCEEDED') return null;
  const amountPence = Math.round((deposit.amountPence * percent) / 100);
  if (amountPence < 1) return null;
  const byStaff = actor && actor.role !== 'CUSTOMER';
  const { transaction, created } = await repo.insertPendingDepositRefund(
    {
      bookingId,
      depositTransactionId: deposit.id,
      amountPence,
      idempotencyKey: createIdempotencyKey(bookingId, 'DEPOSIT_REFUND'),
      reason: byStaff ? (reason ?? null) : null,
      processedBy: byStaff ? actor.id : null,
    },
    db,
  );
  if (created) {
    await audit.record(
      {
        ...actorFields(actor),
        action: 'TRANSACTION_STARTED',
        entityType: 'PAYMENT_TRANSACTION',
        entityId: transaction.id,
        toState: 'PENDING',
        reason: 'DEPOSIT_REFUND',
        requestId,
      },
      db,
    );
  }
  return {
    transactionId: transaction.id,
    status: transaction.status,
    amountPence: transaction.amountPence,
  };
}

/**
 * F/C-2.1, F/C-2.2 steps 2 and 3, after the cancel has committed: ask the gateway for the
 * refund against the deposit's own charge (MS-BK-08), then record the outcome in a
 * transaction of its own. SUCCEEDED issues a credit note copying the deposit invoice's
 * snapshots. A refusal is FAILED, for the admin queue (BR-28, F/C-8). If the gateway
 * cannot be reached the row stays PENDING and F/C-8 looks it up later; it is never sent
 * twice from here. Only a PENDING row is sent, so calling this again is safe.
 * @returns {Promise<{ outcome: 'SUCCEEDED' | 'FAILED' | 'UNKNOWN', creditNoteNumber?: string }>}
 */
export async function sendDepositRefund({ transactionId, actor, requestId }, { deps } = {}) {
  return sendRefund({ transactionId, actor, requestId, type: 'DEPOSIT_REFUND' }, { deps });
}

/**
 * The same for any one refund row. T-64's goodwill refund sends its SERVICE_REFUND rows with
 * it, each against its own charge (ERD G-1) and with the sequence in its key (BR-17).
 */
export async function sendRefund(
  { transactionId, actor, requestId, type = 'SERVICE_REFUND' },
  { deps } = {},
) {
  if (isInTransaction()) throw new GatewayError('GATEWAY_IN_TRANSACTION');
  const shared = await import('../../shared/db.js');
  const refund = await repo.findTransaction(transactionId, shared.pool);
  if (!refund || refund.type !== type) {
    throw new TypeError(`This needs a ${type} transaction`);
  }
  if (refund.status !== 'PENDING') {
    return { outcome: refund.status };
  }

  const { gateway } = dependencies(deps);
  let result;
  try {
    result = await gateway.refund({
      bookingId: refund.bookingId,
      type,
      ...(refund.sequence && { sequence: refund.sequence }),
      chargeRef: refund.refundsChargeRef,
      amountPence: refund.amountPence,
    });
  } catch (error) {
    // 404 unknown_charge or 422 exceeds_refundable: a definite no. Anything else: unknown.
    const refused =
      error instanceof GatewayError &&
      error.code === 'GATEWAY_HTTP_ERROR' &&
      [404, 422].includes(error.httpStatus);
    if (!refused) return { outcome: 'UNKNOWN' };
    result = { status: 'FAILED', failureCode: 'refund_refused' };
  }

  return recordRefund(refund, result, { actor, requestId });
}

const REFUND_ERROR_CODES = { refund_refused: 'REFUND_REFUSED', not_found: 'NOT_FOUND' };

/**
 * Step 3 of any refund: record a definite answer from the gateway, in a transaction of its own.
 * Used right after the refund was sent, and by T-66 when that answer was lost (F/C-8).
 * @param {object} refund findTransaction's answer
 * @param {{ status: string, refundRef?: string, failureCode?: string }} result
 */
export async function recordRefund(refund, result, { actor, requestId } = {}) {
  const shared = await import('../../shared/db.js');
  const event = (action, toState, reason) => ({
    ...actorFields(actor),
    action,
    entityType: 'PAYMENT_TRANSACTION',
    entityId: refund.id,
    fromState: 'PENDING',
    toState,
    reason,
    requestId,
  });

  return shared.withTransaction(async (db) => {
    if (result.status !== 'SUCCEEDED') {
      const code = REFUND_ERROR_CODES[result.failureCode] ?? 'REFUND_FAILED';
      if (await repo.markFailed(refund.id, code, db)) {
        await audit.record(event('TRANSACTION_FAILED', 'FAILED', code), db);
      }
      return { outcome: 'FAILED' };
    }
    if (!(await repo.markRefundSucceeded(refund.id, result.refundRef, db))) {
      return { outcome: (await repo.findTransaction(refund.id, db)).status };
    }
    await audit.record(event('TRANSACTION_SUCCEEDED', 'SUCCEEDED', refund.type), db);
    const snapshot = await repo.findInvoiceForTransaction(refund.refundsTransactionId, db);
    if (!snapshot) return { outcome: 'SUCCEEDED' };
    const { invoiceNumber } = await issueInvoice('CREDIT_NOTE', refund.id, snapshot, {
      db,
      actor,
      requestId,
    });
    return { outcome: 'SUCCEEDED', creditNoteNumber: invoiceNumber };
  });
}
