import pg from 'pg';
import { withTransaction } from '../../shared/db.js';
import { record } from '../../shared/audit.js';
import { ForbiddenError, ValidationError } from '../../shared/errors.js';
import * as bookings from '../bookings/index.js';
import { listActiveTechnicians } from '../staff/index.js';
import { lockDays } from './service.js';
import { allocationDays, insertWindow } from './unavailability-repository.js';

function requireAdmin(actor) {
  if (!actor?.id || actor.role !== 'GARAGE_ADMIN') throw new ForbiddenError();
}

/** W-35: show only active technicians to the garage administrator. */
export function techniciansForForm(actor) {
  requireAdmin(actor);
  return listActiveTechnicians();
}

// Error names are mutable. Never copy arbitrary exception strings into the log.
const safeErrorNames = new Set([
  'Error',
  'TypeError',
  'ReferenceError',
  'RangeError',
  'SyntaxError',
  'ValidationError',
  'ForbiddenError',
  'ConflictError',
  'NotFoundError',
  'DatabaseError',
  'error', // pg reports the wire message name in lower case.
]);

function unverified(error) {
  const name = error?.name;
  const cause = { errorName: safeErrorNames.has(name) ? name : 'UnknownError' };
  if (error instanceof pg.DatabaseError) {
    cause.errorType = 'DatabaseError';
    if (typeof error.code === 'string' && /^[0-9A-Z]{5}$/.test(error.code))
      cause.errorCode = error.code;
  }
  return { unverified: true, cause };
}

/**
 * US-BK-11: persist and audit the absence before T-94 starts its own transactions.
 * `requestId` (BR-44) goes on the UNAVAILABILITY_RECORDED event and on every booking
 * event T-94 writes, so one request's changes can be followed in the audit log.
 * @returns {Promise<{ moved: number, flagged: number } | { unverified: true, cause: object }>}
 */
export async function saveUnavailability(input, actor, { requestId } = {}) {
  requireAdmin(actor);
  const { technicianId, startAt, endAt, category } = input;
  await withTransaction(async (db) => {
    const days = await allocationDays(input, db);
    if (days.length) await lockDays(days, { db });
    const technicians = await listActiveTechnicians({ db });
    if (!technicians.some((t) => t.id === technicianId))
      throw new ValidationError({ technicianId: 'Choose an active technician.' });
    const saved = await insertWindow(input, actor.id, db);
    if (!saved) throw new ValidationError({ endAt: 'End must be in the future.' });
    await record(
      {
        actorType: 'USER',
        actorUserId: actor.id,
        actorRoleSnapshot: actor.role,
        action: 'UNAVAILABILITY_RECORDED',
        entityType: 'TECHNICIAN_UNAVAILABILITY',
        entityId: saved.id,
        details: { technicianId, startAt, endAt, category },
        requestId,
      },
      db,
    );
  });

  // F/C-3: earlier bookings may already be committed if a later one fails.
  try {
    const results = await bookings.flagForReassignment(technicianId, { startAt, endAt }, actor, {
      requestId,
    });
    const moved = results.filter(
      (b) => b.status === 'CONFIRMED' && b.technicianId && b.technicianId !== technicianId,
    ).length;
    const flagged = results.filter((b) => b.status === 'REASSIGNMENT_REQUIRED').length;
    if (moved + flagged === results.length) return { moved, flagged };
  } catch (error) {
    // Never report zero or suggest saving the same absence again.
    return unverified(error);
  }
  return { unverified: true, cause: { reason: 'incomplete_result' } };
}
