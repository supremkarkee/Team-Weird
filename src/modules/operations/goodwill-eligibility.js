/**
 * T-67.4 goodwill refund authorisation and booking eligibility.
 *
 * US-BK-14, BR-27, MS-BK-09, W-38, F/C-2.3
 *
 * Operations checks administrator identity and booking status.
 * Payments remains responsible for transactional refund limits,
 * original charge allocation and payment destinations.
 */

import { z } from 'zod';

import { ConflictError, ForbiddenError, NotFoundError } from '../../shared/errors.js';

import { goodwillBookingIdSchema } from './goodwill-validation.js';

const administratorIdSchema = z.uuid();

const eligibleStatuses = new Set(['COMPLETED', 'NO_SHOW', 'UNRESOLVED']);

/**
 * Require an authenticated garage administrator.
 *
 * @param {{id: string, role: string}} actor Trusted session identity.
 * @returns {void}
 * @throws {ForbiddenError} When the actor is not authorised.
 */
export function requireGoodwillAdmin(actor) {
  if (actor?.role !== 'GARAGE_ADMIN' || !administratorIdSchema.safeParse(actor.id).success) {
    throw new ForbiddenError('wrong_role');
  }
}

/**
 * Determine whether BR-27 permits goodwill refunds for this status.
 *
 * Financial eligibility is checked separately by payments.
 *
 * @param {unknown} status Current booking status.
 * @returns {boolean}
 */
export function isGoodwillStatusEligible(status) {
  return typeof status === 'string' && eligibleStatuses.has(status);
}

/**
 * Require an existing booking in an eligible state.
 *
 * @param {object|null|undefined} booking Trusted booking record.
 * @returns {void}
 * @throws {NotFoundError} When the booking is missing.
 * @throws {ConflictError} When its status prevents goodwill refunds.
 */
export function requireGoodwillEligibleBooking(booking) {
  if (!booking) {
    throw new NotFoundError();
  }

  if (!isGoodwillStatusEligible(booking.status)) {
    throw new ConflictError('goodwill_not_eligible');
  }
}

/**
 * Prepare trusted booking and actor arguments.
 *
 * Authorisation precedes identifier validation to avoid exposing
 * booking identifier validity to unauthorised callers.
 *
 * @param {unknown} bookingId Booking UUID supplied through the route.
 * @param {{id: string, role: string}} actor Trusted session identity.
 * @returns {{bookingId: string, actor: {id: string, role: string}}}
 */
export function prepareGoodwillRequest(bookingId, actor) {
  requireGoodwillAdmin(actor);

  const identifier = goodwillBookingIdSchema.safeParse(bookingId);

  if (!identifier.success) {
    throw new NotFoundError();
  }

  return {
    bookingId: identifier.data,
    actor: {
      id: actor.id,
      role: actor.role,
    },
  };
}
