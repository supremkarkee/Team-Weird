/**
 * T-67.4 / US-BK-14 / BR-27 / BR-17 / F/C-2.3.
 *
 * Administrator goodwill refund execution through the public
 * T-64 payments contract.
 *
 * Payments owns transaction boundaries, authoritative financial
 * calculations, gateway communication and refund allocation.
 */

import * as payments from '../payments/index.js';
import { validate } from '../../shared/validate.js';
import { prepareGoodwillRequest } from './goodwill-eligibility.js';
import { goodwillSubmissionSchema } from './goodwill-validation.js';

/**
 * Execute one administrator goodwill refund submission.
 *
 * The expected refundable amount is supplied for comparison
 * against the authoritative balance inside the payment transaction.
 *
 * A pending outcome must be reported to the administrator.
 * Never automatically repeat a refund request.
 *
 * @param {string} bookingId Booking identifier from the route.
 * @param {unknown} input Untrusted administrator form submission.
 * @param {{id: string, role: string}} actor Authenticated session user.
 * @param {{requestId?: string, deps?: object}} options Trusted server dependencies.
 * @returns {Promise<object>} Payment-owned refund outcome.
 */
export async function recordGoodwillRefund(bookingId, input, actor, { requestId, deps } = {}) {
  // Authorisation must precede booking and form validation.
  const request = prepareGoodwillRequest(bookingId, actor);

  // Retain only the three fields permitted by T-64.
  const submission = validate(goodwillSubmissionSchema, input);

  // T-64 owns its transactions and verifies eligibility again
  // under the booking lock before reserving any refund amount.
  return payments.refundGoodwill(
    request.bookingId,
    {
      refundPercent: submission.refundPercent,
      reason: submission.reason,
      expectedRefundablePence: submission.expectedRefundablePence,
    },
    request.actor,
    {
      requestId,
      deps,
    },
  );
}
