// T-25, US-BK-01: which candidate slots are free (BR-03, BR-05, BR-06, BR-09).
// Pure: no database and no clock. The caller passes only active bookings (BR-04)
// and only the slots that pass BR-01 and BR-02.

/** BR-03: half-open intervals [start, end) conflict only if they truly overlap. */
export function overlaps(a, b) {
  return a.startAt < b.endAt && a.endAt > b.startAt;
}

/**
 * @param {object} input
 * @param {{ day: string, time: string, startAt: Date, endAt: Date }[]} input.candidates
 *   every possible slot, in order ('YYYY-MM-DD', 'HH:MM' and the exact instants)
 * @param {number[]} input.bayNumbers active bays
 * @param {string[]} input.technicianIds active technicians (BR-06)
 * @param {{ bayNumber: number, technicianId: string, startAt: Date, endAt: Date }[]} input.bookings
 *   active bookings only (BR-04)
 * @param {{ technicianId: string, startAt: Date, endAt: Date }[]} input.unavailability
 * @returns {{ day: string, times: string[] }[]} only dates and start times (BR-09), in
 *   candidate order. Every candidate day is listed, even one with no times left (W-12).
 */
export function availableSlots({
  candidates,
  bayNumbers,
  technicianIds,
  bookings,
  unavailability,
}) {
  const byDay = new Map();

  for (const slot of candidates) {
    if (!byDay.has(slot.day)) byDay.set(slot.day, []);

    // BR-05: at least one bay free for the whole slot...
    const bayFree = bayNumbers.some(
      (bay) => !bookings.some((b) => b.bayNumber === bay && overlaps(b, slot)),
    );
    if (!bayFree) continue;

    // ...and at least one technician with no booking and no unavailability in it (BR-06).
    const technicianFree = technicianIds.some(
      (id) =>
        !bookings.some((b) => b.technicianId === id && overlaps(b, slot)) &&
        !unavailability.some((u) => u.technicianId === id && overlaps(u, slot)),
    );
    if (technicianFree) byDay.get(slot.day).push(slot.time);
  }

  // BR-09: nothing but dates and start times leaves this function.
  return [...byDay].map(([day, times]) => ({ day, times }));
}

/**
 * BR-02, CFG-06: the on-the-hour start times a service can use, from opening
 * until the latest start that still ends by closing. Clock times only: the same
 * on every operating day.
 *
 * @param {{ openingTime: string, closingTime: string, durationMinutes: number }} input
 *   'HH:MM' times (on the hour, as W-36 requires) and the service length
 * @returns {string[]} e.g. ['09:00', '10:00', …, '16:00'] for 60 minutes, 09:00–17:00
 */
export function startTimes({ openingTime, closingTime, durationMinutes }) {
  const minutes = (hhmm) => Number(hhmm.slice(0, 2)) * 60 + Number(hhmm.slice(3, 5));
  const open = minutes(openingTime);
  const close = minutes(closingTime);
  const times = [];
  for (let start = open; start + durationMinutes <= close; start += 60) {
    const hh = String(Math.floor(start / 60)).padStart(2, '0');
    const mm = String(start % 60).padStart(2, '0');
    times.push(`${hh}:${mm}`);
  }
  return times;
}

/**
 * Every day from fromDay to toDay for the W-12 calendar, with its label and whether it
 * has any start time. Days with none (weekends, closed, full) are shown greyed out.
 */
export function calendar({ fromDay, toDay, days }) {
  const timesByDay = new Map(days.map((d) => [d.day, d.times]));
  const format = new Intl.DateTimeFormat('en-GB', {
    weekday: 'short',
    day: 'numeric',
    month: 'short',
    timeZone: 'UTC', // the dates are already garage-local calendar dates
  });
  const result = [];
  for (let d = new Date(`${fromDay}T00:00:00Z`); ; d.setUTCDate(d.getUTCDate() + 1)) {
    const day = d.toISOString().slice(0, 10);
    if (day > toDay) break;
    const times = timesByDay.get(day) ?? [];
    result.push({ day, label: format.format(d), times, available: times.length > 0 });
  }
  return result;
}