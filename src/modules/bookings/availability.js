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