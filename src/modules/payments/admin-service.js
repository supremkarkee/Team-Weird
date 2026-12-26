// T-64: the money actions Pair 3's screens call: the goodwill refund (US-BK-14, F/C-2.3), the
// manual settlement (US-BK-15, F/C-4.1) and the gateway's status (US-STF-06), behind
// payments/index.js. Each checks the caller's role itself (MS-BK-09) and owns its transactions,
// so never call one inside withTransaction() (BR-18).
import * as audit from '../../shared/audit.js';
import { withTransaction } from '../../shared/db.js';
import {
  ConflictError,
  ForbiddenError,
  NotFoundError,
  ValidationError,
} from '../../shared/errors.js';
import { isInTransaction } from '../../shared/transaction-context.js';
import { validate } from '../../shared/validate.js';

import * as adminRepo from './admin-repository.js';
import { createIdempotencyKey, GatewayError } from './gateway-client.js';
import * as repo from './repository.js';
import { actorFields, dependencies, issueInvoice, sendRefund } from './service.js';
import {
  bookingIdSchema,
  externalReferenceInputSchema,
  goodwillRefundSchema,
  transactionIdSchema,
} from './validation.js';

const GOODWILL_STATUSES = ['COMPLETED', 'NO_SHOW', 'UNRESOLVED'];

function requireRole(actor, role) {
  if (actor?.role !== role || typeof actor.id !== 'string') throw new ForbiddenError('wrong_role');
}

function requireBookingId(bookingId) {
  const parsed = bookingIdSchema.safeParse(bookingId);
  if (!parsed.success) throw new NotFoundError();
  return parsed.data;
}

/** F/C-2.3 V2: the booking exists and its status allows a goodwill refund (BR-27). */
function requireGoodwillBooking(booking) {
  if (!booking) throw new NotFoundError();
  if (!GOODWILL_STATUSES.includes(booking.status)) throw new ConflictError('goodwill_not_eligible');
}

const total = (charges, field) => charges.reduce((sum, charge) => sum + charge[field], 0);

/**
 * W-38: what the gateway collected for a booking, what has gone back and what still can.
 * @see index.js for the contract
 */
export async function goodwillAccount(bookingId, actor, { db } = {}) {
  requireRole(actor, 'GARAGE_ADMIN');
  const id = requireBookingId(bookingId);
  db ??= (await import('../../shared/db.js')).pool;
  requireGoodwillBooking(await adminRepo.findBooking(id, db));
  const charges = await adminRepo.refundableCharges(id, db);
  return {
    collectedPence: total(charges, 'amountPence'),
    refundedPence: total(charges, 'refundedPence'),
    refundPendingPence: total(charges, 'unfinishedPence'),
    refundablePence: total(charges, 'refundablePence'),
  };
}

/**
 * US-BK-14, F/C-2.3: refund part or all of what the gateway collected.
 * @see index.js for the contract
 */
export async function refundGoodwill(bookingId, input, actor, { requestId, deps } = {}) {
  requireRole(actor, 'GARAGE_ADMIN');
  if (isInTransaction()) throw new GatewayError('GATEWAY_IN_TRANSACTION');
  const id = requireBookingId(bookingId);
  const { refundPercent, reason, expectedRefundablePence } = validate(goodwillRefundSchema, input);

  const started = await withTransaction(async (db) => {
    requireGoodwillBooking(await adminRepo.findBooking(id, db, { lock: true }));
    const charges = await adminRepo.refundableCharges(id, db);
    const refundable = total(charges, 'refundablePence');
    // BR-17: a second click carries the figure from before the first, so it refunds nothing.
    if (refundable !== expectedRefundablePence) throw new ConflictError('refundable_changed');

    const amountPence = Math.round((total(charges, 'amountPence') * refundPercent) / 100);
    if (amountPence > refundable) {
      throw new ValidationError({
        refundPercent: 'This is more than can still be refunded. Enter a lower percentage.',
      });
    }
    if (amountPence < 1) {
      throw new ValidationError({ refundPercent: 'This comes to less than a penny.' });
    }

    // ERD G-1: one row per charge, balance first, then deposit, each within what is left of it.
    const refunds = [];
    let left = amountPence;
    let sequence = await adminRepo.countServiceRefundKeys(id, db);
    for (const charge of charges) {
      const part = Math.min(left, charge.refundablePence);
      if (part < 1) continue;
      left -= part;
      sequence += 1;
      const transactionId = await adminRepo.insertPendingServiceRefund(
        {
          bookingId: id,
          chargeId: charge.id,
          amountPence: part,
          idempotencyKey: createIdempotencyKey(id, 'SERVICE_REFUND', sequence),
          reason,
          processedBy: actor.id,
        },
        db,
      );
      await audit.record(
        {
          ...actorFields(actor),
          action: 'TRANSACTION_STARTED',
          entityType: 'PAYMENT_TRANSACTION',
          entityId: transactionId,
          toState: 'PENDING',
          reason,
          details: { type: 'SERVICE_REFUND', amountPence: part },
          requestId,
        },
        db,
      );
      refunds.push({ transactionId, amountPence: part });
    }
    return { amountPence, refunds };
  });

  // BR-18: committed, so the gateway may be called now. One charge at a time; one part failing
  // does not stop the next.
  const refunds = [];
  for (const { transactionId, amountPence } of started.refunds) {
    const sent = await sendRefund({ transactionId, actor, requestId }, { deps });
    refunds.push({
      amountPence,
      outcome: sent.outcome,
      creditNoteNumber: sent.creditNoteNumber ?? null,
    });
  }
  return {
    outcome: refunds.every((r) => r.outcome === 'SUCCEEDED') ? 'REFUNDED' : 'PENDING',
    amountPence: started.amountPence,
    refunds,
  };
}

/**
 * US-BK-15, F/C-4.1: record a balance collected outside the system. No gateway call.
 * @see index.js for the contract
 */
export async function settleManually(bookingId, input, actor, { requestId } = {}) {
  requireRole(actor, 'GARAGE_ADMIN');
  const id = requireBookingId(bookingId);
  const { externalReference } = validate(externalReferenceInputSchema, input);

  return withTransaction(async (db) => {
    const booking = await adminRepo.findBooking(id, db, { lock: true });
    if (!booking) throw new NotFoundError();
    if (booking.balanceStatus !== 'OUTSTANDING') throw new ConflictError('nothing_outstanding');

    const amountPence = booking.balancePence;
    const transactionId = await adminRepo.insertManualSettlement(
      { bookingId: id, amountPence, externalReference, processedBy: actor.id },
      db,
    );
    if (!(await adminRepo.settleBalance(id, db))) throw new ConflictError('nothing_outstanding');
    // On the booking, like BALANCE_OUTSTANDING, so it shows in the booking's history (US-GAD-03).
    await audit.record(
      {
        ...actorFields(actor),
        action: 'MANUAL_SETTLEMENT_RECORDED',
        entityType: 'BOOKING',
        entityId: id,
        fromState: 'OUTSTANDING',
        toState: 'SETTLED',
        details: { type: 'MANUAL_SETTLEMENT', amountPence, transactionId },
        requestId,
      },
      db,
    );
    // The balance invoice carries the same snapshots as the deposit's (ERD §5).
    const deposit = await repo.findDeposit(id, db);
    const snapshot = deposit && (await repo.findInvoiceForTransaction(deposit.id, db));
    if (!snapshot) throw new Error('The booking has no deposit invoice to copy');
    const { invoiceNumber } = await issueInvoice('INVOICE', transactionId, snapshot, {
      db,
      actor,
      requestId,
    });
    return { amountPence, invoiceNumber };
  });
}

/**
 * F/C-8, BR-28: the garage refunded a FAILED refund outside the system.
 * @see index.js for the contract
 */
export async function recordExternalRefund(transactionId, input, actor, { requestId } = {}) {
  requireRole(actor, 'GARAGE_ADMIN');
  const id = transactionIdSchema.safeParse(transactionId);
  if (!id.success) throw new NotFoundError();
  const { externalReference } = validate(externalReferenceInputSchema, input);

  return withTransaction(async (db) => {
    const failed = await adminRepo.lockRefund(id.data, db);
    if (!failed) throw new NotFoundError();
    // ERD G-3: only a FAILED refund, and only once.
    if (failed.status !== 'FAILED' || failed.replaced) throw new ConflictError('not_in_queue');

    const replacementId = await adminRepo.insertExternalRefund(
      { failedId: failed.id, externalReference, processedBy: actor.id },
      db,
    );
    await audit.record(
      {
        ...actorFields(actor),
        action: 'EXTERNAL_REFUND_RECORDED',
        entityType: 'PAYMENT_TRANSACTION',
        entityId: replacementId,
        toState: 'SUCCEEDED',
        reason: failed.reason,
        details: { type: failed.type, amountPence: failed.amountPence, replaces: failed.id },
        requestId,
      },
      db,
    );
    // A late payment that was refunded never had an invoice, so it has no credit note (EC-41).
    const snapshot = await repo.findInvoiceForTransaction(failed.chargeId, db);
    const note =
      snapshot &&
      (await issueInvoice('CREDIT_NOTE', replacementId, snapshot, { db, actor, requestId }));
    return { amountPence: failed.amountPence, creditNoteNumber: note?.invoiceNumber ?? null };
  });
}

/**
 * US-STF-06 AC1, W-42: can the gateway be reached right now?
 * @see index.js for the contract
 */
export async function gatewayStatus(actor, { deps } = {}) {
  requireRole(actor, 'TECH_ADMIN');
  try {
    await dependencies(deps).gateway.health();
    return { reachable: true };
  } catch (err) {
    if (err instanceof GatewayError) return { reachable: false };
    throw err;
  }
}
