/**
 * T-68.4 manual settlement presentation.
 *
 * US-BK-15, BR-39, F/C-4.1, W-37, #107
 *
 * Prepare a restricted administrator-facing summary using
 * server-retrieved booking and payment information.
 */

import { ConflictError } from '../../shared/errors.js';
import { formatPence } from '../../shared/money.js';

import { requireOutstandingBooking } from './manual-settlement-eligibility.js';

import { isValidSettlementAmount } from './manual-settlement-financials.js';

import { manualSettlementBookingIdSchema } from './manual-settlement-validation.js';

const appointmentDateFormatter = new Intl.DateTimeFormat('en-GB', {
  day: 'numeric',
  month: 'long',
  year: 'numeric',
  timeZone: 'Europe/London',
});

const appointmentTimeFormatter = new Intl.DateTimeFormat('en-GB', {
  hour: '2-digit',
  minute: '2-digit',
  hourCycle: 'h23',
  timeZone: 'Europe/London',
});

/**
 * Require an appointment instant with an explicit timezone.
 */
function appointmentInstant(value) {
  if (typeof value !== 'string' || !/(?:Z|[+-]\d{2}:\d{2})$/i.test(value)) {
    throw new ConflictError('invalid_settlement_appointment');
  }

  const date = new Date(value);

  if (!Number.isFinite(date.getTime())) {
    throw new ConflictError('invalid_settlement_appointment');
  }

  return date;
}

/**
 * Prepare settlement information for W-37.
 *
 * Never accept financial amounts from submitted form fields.
 * The displayed amount does not authorise payment execution.
 *
 * @param {object} booking Restricted booking summary.
 * @param {object} financials Authoritative payment summary.
 * @returns {object} Administrator settlement presentation.
 */
export function createSettlementPresentation(booking, financials) {
  requireOutstandingBooking(booking);

  const identifier = manualSettlementBookingIdSchema.safeParse(booking.id);

  if (
    !identifier.success ||
    typeof financials?.bookingId !== 'string' ||
    identifier.data.toLowerCase() !== financials.bookingId.toLowerCase()
  ) {
    throw new ConflictError('settlement_booking_mismatch');
  }

  if (!isValidSettlementAmount(financials.balancePence)) {
    throw new ConflictError('settlement_balance_unavailable');
  }

  const start = appointmentInstant(booking.startAt);
  const end = appointmentInstant(booking.endAt);

  if (end.getTime() <= start.getTime()) {
    throw new ConflictError('invalid_settlement_appointment');
  }

  return {
    bookingId: identifier.data,
    serviceName: booking.serviceNameSnapshot,
    appointmentDate: appointmentDateFormatter.format(start),
    startTime: appointmentTimeFormatter.format(start),
    endTime: appointmentTimeFormatter.format(end),
    bayNumber: booking.bayNumber,
    balanceStatus: 'OUTSTANDING',
    balanceLabel: 'Outstanding',
    outstandingAmount: formatPence(financials.balancePence),
  };
}
