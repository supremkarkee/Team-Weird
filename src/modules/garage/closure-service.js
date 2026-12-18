// T-23.1, US-BK-17, CFG-03
// Business rules for closing and reopening garage dates.

import { record } from '../../shared/audit.js';
import { withTransaction } from '../../shared/db.js';
import { ConflictError, ForbiddenError } from '../../shared/errors.js';
import { validate } from '../../shared/validate.js';

import { hasActiveBookingsAffecting } from '../bookings/index.js';

import { listActiveBays, listClosedDays, lockBays, lockDays } from './service.js';

import { closeDaySchema, reopenDaySchema } from './closure-validation.js';

import { setClosed } from './closure-repository.js';

// Shared implementation for closing and reopening calendar dates.
async function changeDay(actor, form, requestId, closed) {
  // Defence in depth: only authenticated garage administrators
  // may modify garage closure dates.
  if (!actor?.id || actor.role !== 'GARAGE_ADMIN') {
    throw new ForbiddenError();
  }

  // Validate submitted values before starting the transaction.
  const { day, closureReason } = validate(closed ? closeDaySchema : reopenDaySchema, form);

  return withTransaction(async (db) => {
    // BR-12: Lock the calendar date before acquiring bay locks.
    await lockDays([day], { db });

    // Read the current closure status under the calendar lock.
    const [existing] = await listClosedDays(day, day, { db });

    // Avoid duplicate updates and unnecessary audit events.
    if (Boolean(existing) === closed) {
      return false;
    }

    if (closed) {
      // BR-12: Lock active garage bays in ascending order.
      const bays = await listActiveBays({ db });

      if (bays.length) {
        await lockBays(
          bays.map((bay) => bay.bayNumber),
          { db },
        );
      }

      // BR-31: Refuse any closure that would invalidate
      // an existing active booking.
      const affected = await hasActiveBookingsAffecting({ day }, { db });

      if (affected) {
        throw new ConflictError('An active booking depends on this date.');
      }
    }

    // Apply the closure change within the same transaction.
    await setClosed(day, closed, closureReason || null, actor.id, db);

    // ERD Section 7: Record the responsible administrator,
    // requested change and request identifier.
    // Audit failure must roll back the database update.
    await record(
      {
        actorType: 'USER',
        actorUserId: actor.id,
        actorRoleSnapshot: actor.role,

        action: closed ? 'DAY_CLOSED' : 'DAY_REOPENED',

        entityType: 'CALENDAR_DAY',

        requestId,

        details: {
          day,
          isClosed: {
            from: !closed,
            to: closed,
          },
        },
      },
      db,
    );

    return true;
  });
}

/**
 * US-BK-17: Close a garage date.
 *
 * @param {{id: string, role: string}} actor Authenticated session user.
 * @param {object} form Submitted closure information.
 * @param {string} requestId Request identifier for audit logging.
 * @returns {Promise<boolean>} True when a date was closed.
 */
export function closeDay(actor, form, requestId) {
  return changeDay(actor, form, requestId, true);
}

/**
 * US-BK-17: Reopen a previously closed garage date.
 *
 * @param {{id: string, role: string}} actor Authenticated session user.
 * @param {object} form Submitted calendar date.
 * @param {string} requestId Request identifier for audit logging.
 * @returns {Promise<boolean>} True when a date was reopened.
 */
export function reopenDay(actor, form, requestId) {
  return changeDay(actor, form, requestId, false);
}
