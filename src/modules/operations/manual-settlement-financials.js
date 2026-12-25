/**
 * T-68.4 manual settlement financial information.
 *
 * US-BK-15, BR-39, MS-BK-09, F/C-4.1, W-37, #107
 *
 * Outstanding balances are obtained exclusively through
 * the public payments interface.
 *
 * This module performs no financial mutations.
 */

import * as payments from '../payments/index.js';

import { ConflictError } from '../../shared/errors.js';

import { prepareSettlementRequest } from './manual-settlement-eligibility.js';

// PostgreSQL integer upper boundary for balance_pence.
const MAX_BALANCE_PENCE = 2147483647;

/**
 * Require a positive, whole number of pence within the
 * existing database representation.
 *
 * @param {unknown} value Outstanding balance in pence.
 * @returns {boolean}
 */
export function isValidSettlementAmount(value) {
  return Number.isSafeInteger(value) && value > 0 && value <= MAX_BALANCE_PENCE;
}

/**
 * Select the requested booking from the authorised queue.
 * Reject missing or ambiguous financial information.
 *
 * @param {string} bookingId Validated booking UUID.
 * @param {object[]} balances Authoritative outstanding balances.
 * @returns {{bookingId: string, balancePence: number}}
 */
export function selectOutstandingBalance(bookingId, balances) {
  if (!Array.isArray(balances)) {
    throw new ConflictError('settlement_balance_unavailable');
  }

  const matches = balances.filter(
    (entry) =>
      typeof entry?.bookingId === 'string' &&
      entry.bookingId.toLowerCase() === bookingId.toLowerCase(),
  );

  if (matches.length === 0) {
    throw new ConflictError('balance_not_outstanding');
  }

  if (matches.length !== 1) {
    throw new ConflictError('ambiguous_settlement_balance');
  }

  const balance = matches[0];

  if (!isValidSettlementAmount(balance.balancePence)) {
    throw new ConflictError('settlement_balance_unavailable');
  }

  return {
    bookingId: balance.bookingId,
    balancePence: balance.balancePence,
  };
}

/**
 * Retrieve the outstanding balance for an authorised administrator.
 *
 * The returned amount is for presentation only. The payments
 * module must recheck the balance during settlement execution.
 *
 * @param {string} bookingId Booking identifier from the route.
 * @param {{id: string, role: string}} actor Trusted session identity.
 * @param {{db?: object}} [options] Optional database dependency.
 * @returns {Promise<{bookingId: string, balancePence: number}>}
 */
export async function getSettlementFinancials(bookingId, actor, { db } = {}) {
  const request = prepareSettlementRequest(bookingId, actor);

  const balances = await payments.listOutstandingBalances(request.actor, { db });

  return selectOutstandingBalance(request.bookingId, balances);
}
