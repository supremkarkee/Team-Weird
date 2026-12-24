// T-58.3, US-BK-12, BR-01, BR-02, BR-03, BR-35,
// BR-45, BR-47, W-32, #96
// Retrieve technician availability for a proposed appointment.

import { ValidationError } from '../../shared/errors.js';
import { validate } from '../../shared/validate.js';

import * as bookings from '../bookings/index.js';
import * as garage from '../garage/index.js';
import * as staff from '../staff/index.js';

import { currentGarageDay } from './repository.js';
import { getEligibleBooking } from './reassignment-service.js';
import { appointmentSchema } from './reassignment-validation.js';
import { filterAvailableTechnicians } from './reassignment-availability.js';
import { resolveAppointmentStart } from './rescheduling-repository.js';

/**
 * Convert a validated HH:MM time into minutes after midnight.
 *
 * @param {string} value Local appointment time.
 * @returns {number} Minutes after midnight.
 */
function toMinutes(value) {
  const [hours, minutes] = value.split(':').map(Number);

  return hours * 60 + minutes;
}

/**
 * Check the proposed appointment against the garage calendar.
 *
 * @param {object} appointment Validated appointment.
 * @param {object} settings Garage configuration.
 * @param {string} today Garage-local database date.
 * @param {number} durationMinutes Existing appointment duration.
 */
function validateAppointmentWindow(appointment, settings, today, durationMinutes) {
  const selectedDate = new Date(`${appointment.day}T00:00:00Z`);

  const horizon = new Date(`${today}T00:00:00Z`);

  horizon.setUTCDate(horizon.getUTCDate() + settings.horizonDays);

  const lastDay = horizon.toISOString().slice(0, 10);

  if (appointment.day <= today || appointment.day > lastDay) {
    throw new ValidationError({
      day: 'Choose a future date within the booking window.',
    });
  }

  const weekday = selectedDate.getUTCDay() || 7;

  if (!settings.operatingWeekdays.includes(weekday)) {
    throw new ValidationError({
      day: 'The garage does not operate on this day.',
    });
  }

  const requestedStart = toMinutes(appointment.time);
  const requestedEnd = requestedStart + durationMinutes;

  const opening = toMinutes(settings.openingTime);
  const closing = toMinutes(settings.closingTime);

  if (requestedStart < opening || requestedEnd > closing || (requestedStart - opening) % 60 !== 0) {
    throw new ValidationError({
      time: 'Choose an appointment within garage operating hours.',
    });
  }
}

/**
 * Retrieve technician options for a proposed appointment.
 *
 * The original booking determines the appointment duration.
 * Browser-supplied durations and technician identities are ignored.
 * The Bookings module rechecks availability during the final write.
 *
 * @param {string} bookingId Existing booking UUID.
 * @param {object} input Proposed appointment date and time.
 * @param {{id: string, role: string}} actor Trusted session identity.
 * @param {{db?: object}} [options] Optional database connection.
 * @returns {Promise<object>} Proposed appointment and technician options.
 */
export async function getReschedulingOptions(bookingId, input, actor, { db } = {}) {
  // Enforce administrator access and booking eligibility first.
  const booking = await getEligibleBooking(bookingId, actor, { db });

  const appointment = validate(appointmentSchema, input ?? {});

  const settings = await garage.getSettings({ db });

  const today = await currentGarageDay(settings.timeZone, { db });

  // Derive duration from trusted booking timestamps.
  const durationMinutes = (Date.parse(booking.endAt) - Date.parse(booking.startAt)) / 60000;

  if (!Number.isInteger(durationMinutes) || durationMinutes <= 0) {
    throw new Error('Invalid stored booking duration.');
  }

  validateAppointmentWindow(appointment, settings, today, durationMinutes);

  // Reject explicitly closed garage dates.
  const closures = await garage.listClosedDays(appointment.day, appointment.day, { db });

  if (closures.length > 0) {
    throw new ValidationError({
      day: 'The garage is closed on this date.',
    });
  }

  const startAt = await resolveAppointmentStart(
    appointment.day,
    appointment.time,
    settings.timeZone,
    { db },
  );

  if (!startAt) {
    throw new ValidationError({
      time: 'Choose a valid, unambiguous appointment time.',
    });
  }

  const endAt = new Date(Date.parse(startAt) + durationMinutes * 60000).toISOString();

  // Sequence database reads for shared PostgreSQL clients.
  const technicians = await staff.listActiveTechnicians({ db });

  const activeBookings = await bookings.find(
    {
      fromDay: appointment.day,
      toDay: appointment.day,
    },
    actor,
    {
      db,
      activeOnly: true,
    },
  );

  const unavailability = await garage.listUnavailability(startAt, endAt, { db });

  const availableTechnicians = filterAvailableTechnicians({
    technicians,
    activeBookings,
    unavailability,
    bookingId: booking.id,
    startAt,
    endAt,
  });

  return {
    bookingId: booking.id,
    appointment: {
      day: appointment.day,
      time: appointment.time,
      startAt,
      endAt,
      durationMinutes,
    },
    availableTechnicians,
  };
}
