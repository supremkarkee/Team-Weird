import { ConflictError } from '../../shared/errors.js';
import { isInTransaction } from '../../shared/transaction-context.js';
import { depositState } from '../payments/index.js';
import * as repository from './sweep-repository.js';

/**
 * T-65.4 / F/C-6.1: build the sweep with shared transaction/audit dependencies.
 * The clock is injectable for deterministic tests; production uses databaseNow.
 * @param {{withTransaction: Function, recordAudit: Function, clock?: Function,
 *   repo?: typeof repository, getDepositState?: Function}} dependencies Internal services, never request data.
 * @returns {() => Promise<{expired: number, unresolved: number, skippedPayments: number}>}
 */
export function createBookingSweep({
  withTransaction,
  recordAudit,
  clock = repository.databaseNow,
  repo = repository,
  getDepositState = depositState,
}) {
  return async function sweep() {
    if (isInTransaction()) throw new TypeError('The booking sweep owns its transaction');
    let conflict;
    try {
      return await withTransaction(async (db) => {
        const cutoff = await clock(db);
        if (!(cutoff instanceof Date) || !Number.isFinite(cutoff.getTime())) {
          throw new TypeError('The sweep clock must return a valid Date');
        }
        const due = await repo.lockDueBookings(cutoff, db);
        const result = { expired: 0, unresolved: 0, skippedPayments: 0 };
        for (const booking of due) {
          const hold = booking.status === 'PENDING_PAYMENT';
          // BR-20 / F/C-6.1: read after the booking lock, not in its SELECT snapshot.
          if (hold && (await getDepositState(booking.id, { db })).status === 'PENDING') {
            result.skippedPayments += 1;
            continue;
          }
          const changed = hold
            ? await repo.expireLapsedHold(booking.id, cutoff, db)
            : await repo.markUnresolved(booking.id, cutoff, db);
          if (!changed) {
            conflict = booking;
            throw new ConflictError('sweep_transition_conflict');
          }
          // BR-44, ERD Section 7: the transition and SYSTEM audit commit together.
          await recordAudit(
            {
              actorType: 'SYSTEM',
              action: hold ? 'BOOKING_EXPIRED' : 'BOOKING_UNRESOLVED',
              entityType: 'BOOKING',
              entityId: booking.id,
              fromState: booking.status,
              toState: hold ? 'EXPIRED' : 'UNRESOLVED',
              reason: hold ? 'BR-20' : 'BR-36',
            },
            db,
          );
          if (hold) result.expired += 1;
          else result.unresolved += 1;
        }
        return result;
      });
    } catch (error) {
      // The failed transaction rolled back, so log its refused guard separately.
      if (conflict && error instanceof ConflictError) {
        await withTransaction((db) =>
          recordAudit(
            {
              actorType: 'SYSTEM',
              action: 'TRANSITION_CONFLICT',
              entityType: 'BOOKING',
              entityId: conflict.id,
              fromState: conflict.status,
              reason: conflict.status === 'PENDING_PAYMENT' ? 'TR-03' : 'TR-11',
            },
            db,
          ),
        );
      }
      throw error;
    }
  };
}

/**
 * Production entry point: lazy loading keeps the public booking contracts inert.
 * @returns {Promise<{expired: number, unresolved: number, skippedPayments: number}>}
 */
export async function runScheduledSweep() {
  const [{ withTransaction }, { record }] = await Promise.all([
    import('../../shared/db.js'),
    import('../../shared/audit.js'),
  ]);
  return createBookingSweep({ withTransaction, recordAudit: record })();
}
