// T-98: the garage admin's booking reads (US-GAD-01; W-28, W-29, W-30, W-31) behind the
// T-22.1 contracts bookings.find and bookings.get in index.js, which imports this file on
// first use so the interface stays configuration-free. Read-only.
import { ForbiddenError } from '../../shared/errors.js';
import { validate } from '../../shared/validate.js';

import * as repo from './repository.js';
import { bookingFiltersSchema } from './validation.js';

/** The garage admin, from req.user (US-GAD-01, MS-BK-09). */
function requireGarageAdmin(actor) {
  if (actor?.role !== 'GARAGE_ADMIN' || typeof actor.id !== 'string') {
    throw new ForbiddenError('wrong_role');
  }
}

/**
 * US-GAD-01 AC1, AC3, BR-36: bookings matching every filter given, flagged ones first,
 * then soonest start. `{}` is every booking, in every status.
 * @param {object} filters BookingFilters (index.js)
 * @param {{ id: string, role: string }} actor req.user
 * @param {{ db?: object }} [options]
 * @returns {Promise<object[]>} BookingSummary[]
 * @throws {ForbiddenError} not a garage admin (403)
 * @throws {import('../../shared/errors.js').ValidationError} a bad or unknown filter (400)
 */
export async function find(filters, actor, { db } = {}) {
  requireGarageAdmin(actor);
  const valid = validate(bookingFiltersSchema, filters ?? {});
  return repo.findBookings(valid, db);
}
