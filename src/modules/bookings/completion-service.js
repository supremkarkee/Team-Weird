import { withTransaction } from '../../shared/db.js';
import * as audit from '../../shared/audit.js';
import { ConflictError, ForbiddenError } from '../../shared/errors.js';
import { isInTransaction } from '../../shared/transaction-context.js';
import { validate } from '../../shared/validate.js';
import * as payments from '../payments/index.js';
import * as repo from './completion-repository.js';
import { completionSchema } from './completion-validation.js';
import { technicianActorSchema, technicianJobIdSchema } from './technician-validation.js';

function requireAssignedIdentity(bookingId, actor) {
  if (!technicianActorSchema.safeParse(actor).success) throw new ForbiddenError('wrong_role');
  if (!technicianJobIdSchema.safeParse(bookingId).success) throw new ForbiddenError('not_assigned');
}
const actorFields = (actor) =>
  actor
    ? { actorType: 'USER', actorUserId: actor.id, actorRoleSnapshot: actor.role }
    : { actorType: 'SYSTEM' };

/**
 * US-BK-10, BR-37/38, F/C-4: commit the work, then send the single balance attempt,
 * then record its outcome. A timeout leaves the job completed and payment PENDING.
 * @param {string} bookingId Job UUID.
 * @param {object} input Work notes and optional per-visit mileage only.
 * @param {{id: string, role: string}} actor Trusted technician session.
 * @param {{requestId?: string, paymentDeps?: object}} [options] Gateway injection is test-only.
 * @returns {Promise<{outcome: 'PAID'|'OUTSTANDING'|'PENDING'}>} No financial/card details.
 */
export async function completeTechnicianJob(
  bookingId,
  input,
  actor,
  { requestId, paymentDeps } = {},
) {
  requireAssignedIdentity(bookingId, actor);
  if (isInTransaction()) throw new TypeError('Job completion owns its transaction boundaries');
  const prepared = await withTransaction(async (db) => {
    const booking = await repo.lockAssignedForCompletion(bookingId, actor.id, db);
    if (!booking) throw new ForbiddenError('not_assigned');
    if (booking.status !== 'CONFIRMED') throw new ConflictError('job_not_confirmed');
    if (!booking.started) throw new ConflictError('job_not_started');
    const valid = validate(completionSchema, input);
    await repo.insertServiceRecord(booking, actor.id, valid, db);
    if (!(await repo.markCompleted(bookingId, actor.id, db)))
      throw new ConflictError('job_changed');
    const balance = await payments.startBalance(
      {
        bookingId,
        amountPence: booking.balancePence,
        actor,
        requestId,
      },
      { db },
    );
    if (!balance.send) throw new ConflictError('balance_already_started');
    await audit.record(
      {
        ...actorFields(actor),
        action: 'BOOKING_COMPLETED',
        entityType: 'BOOKING',
        entityId: bookingId,
        fromState: 'CONFIRMED',
        toState: 'COMPLETED',
        requestId,
      },
      db,
    );
    return balance;
  });
  // BR-18: no open database transaction here. No automatic retry after an unknown result.
  const result = await prepared.send({ deps: paymentDeps });
  if (result.outcome === 'UNKNOWN') return { outcome: 'PENDING' };
  return recordBalanceResult(bookingId, result, { actor, requestId });
}

/**
 * F/C-4 step 3: record a definite answer for the balance, SUCCEEDED or FAILED, with the booking's
 * balance_status. Used right after the charge, and by T-66 when that answer was lost (F/C-8).
 * @param {string} bookingId
 * @param {{ record: Function }} result from payments
 * @param {{ actor?: { id: string, role: string }, requestId?: string }} context without `actor`,
 *   the audit event is the system's
 * @returns {Promise<{ outcome: 'PAID' | 'OUTSTANDING' | 'PENDING' }>}
 */
export async function recordBalanceResult(bookingId, result, { actor, requestId } = {}) {
  return withTransaction(async (db) => {
    if (!(await repo.lockCompletionResult(bookingId, db))) throw new ConflictError('job_changed');
    const status = await result.record(db);
    if (status === 'PENDING') return { outcome: 'PENDING' };
    const balanceStatus = status === 'SUCCEEDED' ? 'SETTLED' : 'OUTSTANDING';
    if (!(await repo.setCompletionBalance(bookingId, balanceStatus, db))) {
      throw new ConflictError('balance_changed');
    }
    if (balanceStatus === 'OUTSTANDING') {
      await audit.record(
        {
          ...actorFields(actor),
          action: 'BALANCE_OUTSTANDING',
          entityType: 'BOOKING',
          entityId: bookingId,
          fromState: 'DEPOSIT_PAID',
          toState: 'OUTSTANDING',
          reason: 'BALANCE_CHARGE_FAILED',
          requestId,
        },
        db,
      );
    }
    return { outcome: balanceStatus === 'SETTLED' ? 'PAID' : 'OUTSTANDING' };
  });
}

/**
 * W-27: fresh database-clock eligibility and simple result messages for the assigned technician.
 * @param {string} bookingId Job UUID.
 * @param {{id: string, role: string}} actor Trusted session.
 * @param {{db?: object}} [options] Optional connection.
 * @returns {Promise<object>} No amounts, invoice snapshots or card data.
 */
export async function getJobCompletion(bookingId, actor, { db } = {}) {
  requireAssignedIdentity(bookingId, actor);
  const record = await repo.completionView(bookingId, actor.id, db);
  if (!record) throw new ForbiddenError('not_assigned');
  const completed = record.status === 'COMPLETED';
  return {
    available: record.status === 'CONFIRMED',
    allowed: record.status === 'CONFIRMED' && record.started,
    outcome: completed
      ? record.balanceStatus === 'SETTLED'
        ? 'PAID'
        : record.balanceStatus === 'OUTSTANDING'
          ? 'OUTSTANDING'
          : 'PENDING'
      : null,
    record:
      completed && record.workNotes != null
        ? {
            workNotes: record.workNotes,
            mileageAtService: record.mileageAtService,
          }
        : null,
  };
}
