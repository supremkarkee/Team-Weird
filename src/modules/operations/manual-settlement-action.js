/**
 * T-68.4 administrator manual settlement action.
 *
 * US-BK-15, BR-39, MS-BK-09, F/C-4.1, W-37, #107
 *
 * T-64 owns the settlement transaction, booking lock,
 * authoritative amount, payment record, audit and invoice.
 *
 * Do not wrap settleManually in another transaction.
 */

import * as payments from '../payments/index.js';

import { ValidationError } from '../../shared/errors.js';

import { prepareSettlementRequest } from './manual-settlement-eligibility.js';

import { manualSettlementSchema } from './manual-settlement-validation.js';

/**
 * Record an outstanding balance collected outside the system.
 *
 * Administrator identity and request correlation come from
 * trusted application context. Only the external reference
 * is accepted from the submitted form.
 *
 * @param {string} bookingId Booking identifier from the route.
 * @param {object} input Submitted settlement form.
 * @param {{id: string, role: string}} actor Authenticated administrator.
 * @param {{requestId?: string}} [options] Request correlation context.
 * @returns {Promise<{amountPence: number, invoiceNumber: string}>}
 */
export async function recordManualSettlement(bookingId, input, actor, { requestId } = {}) {
  const request = prepareSettlementRequest(bookingId, actor);

  const result = manualSettlementSchema.safeParse({
    externalReference: input?.externalReference,
  });

  if (!result.success) {
    throw new ValidationError({
      externalReference: result.error.issues[0].message,
    });
  }

  return payments.settleManually(
    request.bookingId,
    {
      externalReference: result.data.externalReference,
    },
    request.actor,
    { requestId },
  );
}
