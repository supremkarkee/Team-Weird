// T-23.1, US-BK-17, CFG-08
// Business rules for retiring and reactivating garage bays.

import { record } from '../../shared/audit.js';
import { pool, withTransaction } from '../../shared/db.js';
import { ConflictError, ForbiddenError, NotFoundError } from '../../shared/errors.js';
import { validate } from '../../shared/validate.js';

import { hasActiveBookingsAffecting } from '../bookings/index.js';

import { lockDays, lockBays } from './service.js';
import { scheduleDays, lockConfig } from './schedule-repository.js';

import { baySchema } from './bay-validation.js';

import { getBay, listBays, setBayActive } from './bay-repository.js';

// Restrict bay management to garage administrators.
function requireGarageAdmin(actor) {
  if (!actor?.id || actor.role !== 'GARAGE_ADMIN') {
    throw new ForbiddenError();
  }
}

// Retrieve both active and retired bays for W-36.
export async function listManagedBays(actor) {
  requireGarageAdmin(actor);

  return listBays(pool);
}

// Shared business logic for retirement and reactivation.
async function changeBay(actor, form, requestId, active) {
  requireGarageAdmin(actor);

  const { bayNumber } = validate(baySchema, form);

  return withTransaction(async (db) => {
    // BR-12: Retirement must follow the booking lock order.
    // Lock calendar dates first, then the physical bay.
    const dates = active ? null : await scheduleDays(db);

    if (!active) {
      if (dates.length === 0) {
        throw new ConflictError('The booking window is unavailable.');
      }

      await lockDays(dates, { db });
    }

    await lockBays([bayNumber], { db });

    if (!active) {
      // Protect the configuration while verifying the booking window.
      await lockConfig(db);

      if ((await scheduleDays(db)).join() !== dates.join()) {
        throw new ConflictError('The booking window changed. Please retry.');
      }
    }

    const existing = await getBay(bayNumber, db);

    if (!existing) {
      throw new NotFoundError('Bay not found');
    }

    // Prevent duplicate updates and audit records.
    if (existing.isActive === active) {
      return false;
    }

    // BR-31 and EC-18: Refuse retirement when an active
    // booking depends on the selected physical bay.
    if (!active) {
      const affected = await hasActiveBookingsAffecting({ bayNumber }, { db });

      if (affected) {
        throw new ConflictError('An active booking depends on this bay.');
      }
    }

    await setBayActive(bayNumber, active, db);

    // Record the authenticated administrator and state change
    // within the same transaction as the bay update.
    await record(
      {
        actorType: 'USER',
        actorUserId: actor.id,
        actorRoleSnapshot: actor.role,

        action: active ? 'BAY_REACTIVATED' : 'BAY_RETIRED',

        entityType: 'BAY',

        requestId,

        details: {
          bayNumber,
          isActive: {
            from: existing.isActive,
            to: active,
          },
        },
      },
      db,
    );

    return true;
  });
}

// US-BK-17: Retire an existing garage bay.
export function retireBay(actor, form, requestId) {
  return changeBay(actor, form, requestId, false);
}

// US-BK-17: Restore a previously retired garage bay.
export function reactivateBay(actor, form, requestId) {
  return changeBay(actor, form, requestId, true);
}
