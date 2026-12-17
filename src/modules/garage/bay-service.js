// T-23.1, US-BK-17, CFG-08
// Business rules for retiring and reactivating garage bays.

import { record } from '../../shared/audit.js';
import { pool, withTransaction } from '../../shared/db.js';
import { ConflictError, ForbiddenError, NotFoundError } from '../../shared/errors.js';
import { validate } from '../../shared/validate.js';

import { hasActiveBookingsAffecting } from '../bookings/index.js';

import { lockBays } from './service.js';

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

  // Validate submitted values before opening a transaction.
  const { bayNumber } = validate(baySchema, form);

  return withTransaction(async (db) => {
    // BR-12: Lock the selected physical bay before
    // checking its current state and booking allocations.
    await lockBays([bayNumber], { db });

    const existing = await getBay(bayNumber, db);

    if (!existing) {
      throw new NotFoundError('Bay not found');
    }

    // Repeated submissions must not create duplicate
    // database updates or audit records.
    if (existing.isActive === active) {
      return false;
    }

    // BR-31 and EC-18: A bay cannot be retired while
    // active bookings depend on its availability.
    if (!active) {
      const affected = await hasActiveBookingsAffecting({ bayNumber }, { db });

      if (affected) {
        throw new ConflictError('An active booking depends on this bay.');
      }
    }

    // Update the existing physical bay record.
    await setBayActive(bayNumber, active, db);

    // ERD Section 7: Record the authenticated administrator,
    // affected bay, previous state and requested state.
    // Audit failure rolls back the bay update.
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
