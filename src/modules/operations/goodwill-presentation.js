/**
 * T-67.4 goodwill refund presentation.
 *
 * US-BK-14, BR-27, W-38, F/C-2.3
 *
 * Format trusted booking and financial information for display.
 * Payment allocation, refund limits and transaction execution
 * remain the responsibility of the payments module.
 */

import { formatPence, MAX_PENCE } from '../../shared/money.js';

import { requireGoodwillEligibleBooking } from './goodwill-eligibility.js';

const dateFormatter = new Intl.DateTimeFormat('en-GB', {
  day: 'numeric',
  month: 'long',
  year: 'numeric',
  timeZone: 'Europe/London',
});

const timeFormatter = new Intl.DateTimeFormat('en-GB', {
  hour: '2-digit',
  minute: '2-digit',
  hourCycle: 'h23',
  timeZone: 'Europe/London',
});

const statusLabels = Object.freeze({
  COMPLETED: 'Completed',
  NO_SHOW: 'No-show',
  UNRESOLVED: 'Unresolved',
});

/**
 * Prepare a restricted administrator booking summary.
 *
 * @param {object} booking Trusted eligible booking.
 * @returns {object} W-38 booking presentation.
 */
export function createGoodwillBookingSummary(booking) {
  requireGoodwillEligibleBooking(booking);

  const start = new Date(booking.startAt);
  const end = new Date(booking.endAt);

  if (
    !booking.startAt ||
    !booking.endAt ||
    !Number.isFinite(start.getTime()) ||
    !Number.isFinite(end.getTime()) ||
    end <= start
  ) {
    throw new RangeError('Invalid booking appointment interval.');
  }

  return {
    id: booking.id,
    day: booking.day,
    serviceName: booking.serviceNameSnapshot,
    appointmentDate: dateFormatter.format(start),
    startTime: timeFormatter.format(start),
    endTime: timeFormatter.format(end),
    durationMinutes: (end.getTime() - start.getTime()) / 60_000,
    bayNumber: booking.bayNumber,
    status: booking.status,
    statusLabel: statusLabels[booking.status],
  };
}

function validPence(value) {
  return Number.isSafeInteger(value) && value >= 0 && value <= MAX_PENCE;
}

/**
 * Format authoritative payment information supplied by the server.
 *
 * Unknown values must never be presented as zero.
 * The application must not calculate a refund cap from booking
 * prices or accept financial totals from submitted form fields.
 *
 * @param {{
 *   collectedPence?: number,
 *   refundPendingPence?: number,
 *   refundedPence: number,
 *   refundablePence: number
 * }|null|undefined} financials Trusted payment summary.
 * @returns {object} Restricted financial display information.
 */
export function createGoodwillFinancialSummary(financials) {
  if (!validPence(financials?.refundedPence) || !validPence(financials?.refundablePence)) {
    return {
      available: false,
      canRefund: false,
      refundedAmount: null,
      refundableAmount: null,
      message: 'Refund information is currently unavailable. Please try again later.',
    };
  }

  const canRefund = financials.refundablePence > 0;

  return {
    available: true,
    canRefund,
    collectedAmount: validPence(financials.collectedPence)
      ? formatPence(financials.collectedPence)
      : null,
    refundedAmount: formatPence(financials.refundedPence),
    pendingAmount: validPence(financials.refundPendingPence)
      ? formatPence(financials.refundPendingPence)
      : null,
    hasPendingRefund:
      validPence(financials.refundPendingPence) && financials.refundPendingPence > 0,
    refundableAmount: formatPence(financials.refundablePence),
    expectedRefundablePence: financials.refundablePence,
    message: canRefund ? null : 'There are no remaining refundable funds for this booking.',
  };
}
