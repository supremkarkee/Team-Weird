/**
 * T-59.3 / #97
 * Administrator booking cancellation action.
 *
 * US-BK-13, BR-26, BR-28, W-33.
 *
 * The bookings module owns the transactional cancellation,
 * guarded booking transition, audit recording and refund
 * processing.
 */

import * as bookings from '../bookings/index.js';

import { NotFoundError } from '../../shared/errors.js';
import { validate } from '../../shared/validate.js';

import { requireCancellationAdmin } from './cancellation-service.js';

import { adminCancellationSchema, cancellationBookingIdSchema } from './cancellation-validation.js';

/**
 * Cancel an eligible booking as a garage administrator.
 *
 * The actor must originate from the authenticated session.
 * Only validated cancellation fields are forwarded.
 *
 * T-94 owns transaction boundaries and rechecks booking
 * eligibility before committing the cancellation.
 *
 * Refund processing takes place outside the cancellation
 * transaction. Successful completion does not guarantee
 * that a requested refund has succeeded.
 *
 * @param {string} bookingId
 * @param {object} input
 * @param {{id: string, role: string}} actor
 * @param {{paymentDeps?: object}} [options] Trusted test dependencies, never request data.
 * @returns {Promise<void>}
 */
export async function cancelBookingAsAdmin(bookingId, input, actor, { paymentDeps } = {}) {
  requireCancellationAdmin(actor);

  const identifier = cancellationBookingIdSchema.safeParse(bookingId);

  if (!identifier.success) {
    throw new NotFoundError();
  }

  const validated = validate(adminCancellationSchema, input);

  await bookings.cancelAsAdmin(
    identifier.data,
    {
      reason: validated.reason,
      refundPercent: validated.refundPercent,
    },
    {
      id: actor.id,
      role: actor.role,
    },
    { paymentDeps },
  );
}
