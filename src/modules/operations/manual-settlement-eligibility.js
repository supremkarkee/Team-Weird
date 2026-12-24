/**
 * T-68.4 administrator manual settlement eligibility.
 *
 * US-BK-15, BR-39, MS-BK-09, F/C-4.1, W-37, #107
 *
 * The operations module checks administrator access and
 * current booking eligibility before presenting settlement.
 *
 * The payments module must independently enforce the final
 * financial transition within its database transaction.
 */

import { z } from 'zod';

import { ConflictError, ForbiddenError, NotFoundError } from '../../shared/errors.js';

import { manualSettlementBookingIdSchema } from './manual-settlement-validation.js';

const administratorIdSchema = z.uuid();

/**
 * Require an authenticated garage administrator.
 *
 * @param {object} actor Trusted session identity.
 * @returns {{id: string, role: string}}
 * @throws {ForbiddenError} When administrator access is invalid.
 */
export function requireSettlementAdmin(actor) {
  if (
    !actor ||
    typeof actor !== 'object' ||
    Array.isArray(actor) ||
    actor.role !== 'GARAGE_ADMIN' ||
    !administratorIdSchema.safeParse(actor.id).success
  ) {
    throw new ForbiddenError();
  }

  return {
    id: actor.id,
    role: actor.role,
  };
}

/**
 * BR-39 permits settlement only for an outstanding balance.
 *
 * @param {string} balanceStatus Authoritative booking balance status.
 * @returns {boolean}
 */
export function isSettlementEligible(balanceStatus) {
  return balanceStatus === 'OUTSTANDING';
}

/**
 * Require a retrieved booking with an outstanding balance.
 *
 * @param {object|null} booking Booking retrieved by the server.
 * @throws {NotFoundError} When the booking does not exist.
 * @throws {ConflictError} When no outstanding balance exists.
 */
export function requireOutstandingBooking(booking) {
  if (!booking) {
    throw new NotFoundError();
  }

  if (!isSettlementEligible(booking.balanceStatus)) {
    throw new ConflictError('balance_not_outstanding');
  }
}

/**
 * Authorise the session before validating the booking identifier.
 *
 * Financial fields and submitted administrator identities are
 * excluded from the prepared request.
 *
 * @param {string} bookingId Booking identifier from the route.
 * @param {object} actor Trusted authenticated session identity.
 * @returns {{bookingId: string, actor: {id: string, role: string}}}
 */
export function prepareSettlementRequest(bookingId, actor) {
  const administrator = requireSettlementAdmin(actor);

  const result = manualSettlementBookingIdSchema.safeParse(bookingId);

  if (!result.success) {
    throw new NotFoundError();
  }

  return {
    bookingId: result.data,
    actor: administrator,
  };
}
