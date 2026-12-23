// T-58.3, US-BK-12, BR-03, BR-35, BR-47, W-32, #96
// Filter available technicians for reassignment and rescheduling.

/**
 * Convert a supplied instant into milliseconds.
 * Reject invalid values rather than treating them as availability.
 *
 * @param {string|Date} value Appointment instant.
 * @returns {number} Timestamp in milliseconds.
 */
function toTimestamp(value) {
  if (!(value instanceof Date) && typeof value !== 'string') {
    throw new TypeError('Invalid availability timestamp.');
  }

  const timestamp = new Date(value).getTime();

  if (!Number.isFinite(timestamp)) {
    throw new TypeError('Invalid availability timestamp.');
  }

  return timestamp;
}

/**
 * Validate a time interval.
 *
 * @param {object} interval Appointment or unavailable period.
 * @returns {{start: number, end: number}} Validated interval.
 */
function readInterval(interval) {
  const start = toTimestamp(interval.startAt);
  const end = toTimestamp(interval.endAt);

  if (end <= start) {
    throw new RangeError('End time must be after start time.');
  }

  return { start, end };
}

/**
 * Check whether two intervals overlap.
 * Adjacent appointments are permitted.
 *
 * @param {object} first First validated interval.
 * @param {object} second Second validated interval.
 * @returns {boolean} Whether the intervals overlap.
 */
function overlaps(first, second) {
  return first.start < second.end && first.end > second.start;
}

/**
 * Return active technicians available for the requested appointment.
 *
 * Active booking records must be supplied by the owning Bookings
 * module, including unexpired payment holds.
 *
 * @param {object} input Trusted availability data.
 * @param {Array<object>} input.technicians Active technicians.
 * @param {Array<object>} input.activeBookings Occupying bookings.
 * @param {Array<object>} input.unavailability Unavailable periods.
 * @param {string} input.bookingId Booking currently being modified.
 * @param {string|Date} input.startAt Requested start instant.
 * @param {string|Date} input.endAt Requested end instant.
 * @returns {Array<{id: string, fullName: string}>} Available technicians.
 */
export function filterAvailableTechnicians({
  technicians,
  activeBookings,
  unavailability,
  bookingId,
  startAt,
  endAt,
}) {
  if (
    !Array.isArray(technicians) ||
    !Array.isArray(activeBookings) ||
    !Array.isArray(unavailability)
  ) {
    throw new TypeError('Invalid technician availability data.');
  }

  if (typeof bookingId !== 'string' || !bookingId.trim()) {
    throw new TypeError('A booking identifier is required.');
  }

  const requested = readInterval({ startAt, endAt });
  const unavailableIds = new Set();

  // Exclude the booking currently being reassigned or rescheduled.
  for (const booking of activeBookings) {
    if (booking.id === bookingId) {
      continue;
    }

    if (overlaps(requested, readInterval(booking))) {
      unavailableIds.add(booking.technicianId);
    }
  }

  // Exclude technicians with overlapping unavailable periods.
  for (const period of unavailability) {
    if (overlaps(requested, readInterval(period))) {
      unavailableIds.add(period.technicianId);
    }
  }

  // Return only the identity fields required by the staff interface.
  return technicians
    .filter((technician) => !unavailableIds.has(technician.id))
    .map(({ id, fullName }) => ({ id, fullName }));
}
