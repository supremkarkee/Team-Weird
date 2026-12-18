// T-25, US-BK-01: availability for the booking steps (W-11, W-12).
import { NotFoundError } from '../../shared/errors.js';
import * as garage from '../garage/index.js';
import * as staff from '../staff/index.js';

import { availableSlots, startTimes } from './availability.js';
import * as repo from './repository.js';

/**
 * Which dates and start times a service can be booked at (US-BK-01).
 *
 * Reads the garage's settings, closed days, bays and technician unavailability,
 * the active technicians and the active bookings in the window, then runs the
 * availability check. Display only: allocation (T-40) re-checks under locks.
 *
 * @param {string} serviceId an active service's ID
 * @param {{ db?: { query: Function } }} [options]
 * @returns {Promise<{ fromDay: string, toDay: string, days: { day: string, times: string[] }[] }>}
 *   The window (CFG-07) and, for each operating, open day in it, its free start
 *   times. A date in the window that is not listed is a weekend or closed day.
 *   Only dates and start times (BR-09).
 * @throws {NotFoundError} if the service does not exist or is switched off
 */
export async function getAvailability(serviceId, { db } = {}) {
  const services = await garage.listActiveServices({ db });
  const service = services.find((s) => s.id === serviceId);
  if (!service) throw new NotFoundError('Service not found');

  const settings = await garage.getSettings({ db });
  const { fromDay, toDay } = await repo.bookingWindow(settings, db);
  const closedDays = (await garage.listClosedDays(fromDay, toDay, { db })).map((c) => c.day);

  const candidates = await repo.candidateSlots(
    {
      timeZone: settings.timeZone,
      fromDay,
      toDay,
      operatingWeekdays: settings.operatingWeekdays,
      closedDays,
      startTimes: startTimes({ ...settings, durationMinutes: service.durationMinutes }),
      durationMinutes: service.durationMinutes,
    },
    db,
  );
  if (candidates.length === 0) return { fromDay, toDay, days: [] };

  // The two bulk reads cover every candidate at once.
  const windowStart = candidates[0].startAt;
  const windowEnd = candidates.reduce((last, c) => (c.endAt > last ? c.endAt : last), windowStart);

  const [bays, technicians, bookings, unavailability] = await Promise.all([
    garage.listActiveBays({ db }),
    staff.listActiveTechnicians({ db }),
    repo.activeBookingsBetween(windowStart, windowEnd, db),
    garage.listUnavailability(windowStart.toISOString(), windowEnd.toISOString(), { db }),
  ]);

  const days = availableSlots({
    candidates,
    bayNumbers: bays.map((b) => b.bayNumber),
    technicianIds: technicians.map((t) => t.id),
    bookings,
    unavailability: unavailability.map((u) => ({
      technicianId: u.technicianId,
      startAt: new Date(u.startAt),
      endAt: new Date(u.endAt),
    })),
  });
  return { fromDay, toDay, days };
}
