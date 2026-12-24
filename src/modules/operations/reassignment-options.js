// T-58.3, US-BK-12, BR-03, BR-35, BR-47, W-32, #96
// Retrieve available technicians for an existing booking.

import * as bookings from '../bookings/index.js';
import * as garage from '../garage/index.js';
import * as staff from '../staff/index.js';

import { getEligibleBooking } from './reassignment-service.js';
import { filterAvailableTechnicians } from './reassignment-availability.js';

/**
 * Retrieve available technicians for an eligible booking's
 * existing appointment window.
 *
 * All cross-module reads use published public interfaces.
 * Administrator authorisation is checked before availability reads.
 * Database failures propagate to the shared error handler.
 *
 * @param {string} bookingId Booking UUID.
 * @param {{id: string, role: string}} actor Trusted session identity.
 * @param {{db?: object}} [options] Optional database connection.
 * @returns {Promise<object>} Booking summary and available technicians.
 */
export async function getReassignmentOptions(bookingId, actor, { db } = {}) {
  // Verify administrator permissions and booking status first.
  const booking = await getEligibleBooking(bookingId, actor, { db });

  const { day, startAt, endAt } = booking;

  // Execute reads sequentially to support shared PostgreSQL clients
  // without overlapping queries on the same connection.
  const technicians = await staff.listActiveTechnicians({ db });

  const activeBookings = await bookings.find(
    {
      fromDay: day,
      toDay: day,
    },
    actor,
    {
      db,
      activeOnly: true,
    },
  );

  const unavailability = await garage.listUnavailability(startAt, endAt, { db });

  // Exclude conflicting bookings and technician absences.
  const availableTechnicians = filterAvailableTechnicians({
    technicians,
    activeBookings,
    unavailability,
    bookingId: booking.id,
    startAt,
    endAt,
  });

  // W-32: resolve the current technician independently of availability.
  const currentTechnicianName =
    technicians.find((technician) => technician.id === booking.technicianId)?.fullName ??
    'Technician no longer active';

  // Restrict returned booking information to operational needs.
  return {
    booking: {
      id: booking.id,
      day: booking.day,
      startAt: booking.startAt,
      endAt: booking.endAt,
      serviceNameSnapshot: booking.serviceNameSnapshot,
      bayNumber: booking.bayNumber,
      technicianId: booking.technicianId,
      status: booking.status,
    },
    availableTechnicians,
    currentTechnicianName,
  };
}
