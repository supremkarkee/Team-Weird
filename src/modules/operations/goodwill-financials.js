/**
 * T-67.4 / US-BK-14 / BR-27 / W-38.
 *
 * Retrieve authoritative goodwill refund information through
 * the public T-64 payment contract.
 *
 * Payments owns gateway eligibility, refund allocation and
 * pending financial obligations.
 */

import * as payments from '../payments/index.js';
import { MAX_PENCE } from '../../shared/money.js';
import { prepareGoodwillRequest } from './goodwill-eligibility.js';

function validPence(value) {
  return Number.isSafeInteger(value) && value >= 0 && value <= MAX_PENCE;
}

/**
 * Restrict financial information to the public W-38 fields.
 *
 * Unknown or malformed amounts must not enable refund processing.
 * Never derive a refund limit from the original booking price.
 *
 * @param {object|null|undefined} account Payment account summary.
 * @returns {object|null} Restricted authoritative amounts.
 */
export function projectGoodwillFinancials(account) {
  if (
    !validPence(account?.collectedPence) ||
    !validPence(account?.refundedPence) ||
    !validPence(account?.refundPendingPence) ||
    !validPence(account?.refundablePence)
  ) {
    return null;
  }

  const { collectedPence, refundedPence, refundPendingPence, refundablePence } = account;

  // Reject inconsistent financial information without replacing
  // the payment module's authoritative refundable amount.
  if (refundedPence + refundPendingPence + refundablePence > collectedPence) {
    return null;
  }

  return {
    collectedPence,
    refundedPence,
    refundPendingPence,
    refundablePence,
  };
}

/**
 * Retrieve gateway-backed goodwill refund information.
 *
 * Authorisation and identifier validation precede payment access.
 * The authenticated administrator identity is supplied through
 * the existing operations eligibility contract.
 *
 * @param {string} bookingId Booking UUID.
 * @param {{id: string, role: string}} actor Authenticated user.
 * @param {{db?: object}} options Database dependencies.
 * @returns {Promise<object|null>} Authoritative financial summary.
 */
export async function getGoodwillFinancials(bookingId, actor, { db } = {}) {
  const request = prepareGoodwillRequest(bookingId, actor);

  const account = await payments.goodwillAccount(request.bookingId, request.actor, { db });

  return projectGoodwillFinancials(account);
}
