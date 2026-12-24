// W-29: presentation model only. No database work, permissions or state changes.
const label = (minutes) =>
  `${String(Math.floor(minutes / 60)).padStart(2, '0')}:${String(minutes % 60).padStart(2, '0')}`;
const minutes = (time) => Number(time.slice(0, 2)) * 60 + Number(time.slice(3, 5));

/**
 * Build a bays-by-time grid. Separate rows within a bay retain overlapping
 * historical/cancelled records rather than overwriting a booking or hiding it.
 * @param {{settings: object, bays: object[], bookings: object[], technicians: object[]}} input
 * @returns {{columns: object[], rows: object[], bookingCount: number}} Escapable view data; no HTML.
 */
export function buildScheduleGrid({ settings, bays, bookings, technicians }) {
  const format = new Intl.DateTimeFormat('en-GB', {
    timeZone: settings.timeZone,
    hour: '2-digit',
    minute: '2-digit',
    hourCycle: 'h23',
  });
  const localMinutes = (instant) => {
    const parts = format.formatToParts(new Date(instant));
    return (
      Number(parts.find((part) => part.type === 'hour').value) * 60 +
      Number(parts.find((part) => part.type === 'minute').value)
    );
  };
  const names = new Map(technicians.map((technician) => [technician.id, technician.fullName]));
  const cards = bookings.map((booking) => ({
    id: booking.id,
    bayNumber: booking.bayNumber,
    start: localMinutes(booking.startAt),
    end: localMinutes(booking.endAt),
    service: booking.serviceNameSnapshot,
    technician: names.get(booking.technicianId) ?? 'Technician no longer active',
    status: booking.status,
    canReassign:
      ['CONFIRMED', 'REASSIGNMENT_REQUIRED'].includes(booking.status) &&
      new Date(booking.startAt).getTime() > Date.now(),
    statusLabel: booking.status.toLowerCase().split('_').join(' '),
  }));
  const opening = minutes(settings.openingTime);
  const closing = minutes(settings.closingTime);
  if (
    !Number.isInteger(opening) ||
    !Number.isInteger(closing) ||
    closing <= opening ||
    cards.some((card) => card.end <= card.start)
  ) {
    throw new Error('The schedule contains an invalid time interval');
  }
  // Retain historical times outside today's hours; current settings must not
  // visually truncate records. Booking-specific boundaries also preserve minutes.
  const first = cards.reduce((bound, card) => Math.min(bound, card.start), opening);
  const last = cards.reduce((bound, card) => Math.max(bound, card.end), closing);
  const boundaries = new Set([opening, closing, first, last]);
  for (let time = Math.floor(first / 60) * 60 + 60; time < last; time += 60) boundaries.add(time);
  for (const card of cards) {
    boundaries.add(card.start);
    boundaries.add(card.end);
  }
  const times = [...boundaries].sort((a, b) => a - b);
  const columns = [
    { key: 'bay', label: 'Bay' },
    ...times.slice(0, -1).map((time, i) => ({
      key: `time-${i}`,
      label: `${label(time)}–${label(times[i + 1])}`,
    })),
  ];
  const active = new Set(bays.map((bay) => bay.bayNumber));
  const bayNumbers = [...new Set([...active, ...cards.map((card) => card.bayNumber)])].sort(
    (a, b) => a - b,
  );
  const rows = [];
  for (const bayNumber of bayNumbers) {
    const tracks = [];
    const assigned = cards
      .filter((card) => card.bayNumber === bayNumber)
      .sort((a, b) => a.start - b.start || a.end - b.end || a.id.localeCompare(b.id));
    for (const card of assigned) {
      let track = tracks.find((candidate) => candidate[candidate.length - 1].end <= card.start);
      if (!track) {
        track = [];
        tracks.push(track);
      }
      track.push(card);
    }
    if (tracks.length === 0) tracks.push([]);
    tracks.forEach((track, index) => {
      const cells = [];
      let cursor = 0;
      for (const card of track) {
        const start = times.indexOf(card.start);
        const end = times.indexOf(card.end);
        for (; cursor < start; cursor++) cells.push({ span: 1 });
        cells.push({
          span: end - start,
          booking: {
            id: card.id,
            service: card.service,
            technician: card.technician,
            status: card.status,
            canReassign: card.canReassign,
            statusLabel: card.statusLabel,
            startLabel: label(card.start),
            endLabel: label(card.end),
          },
        });
        cursor = end;
      }
      for (; cursor < times.length - 1; cursor++) cells.push({ span: 1 });
      rows.push({
        bayNumber,
        inactive: !active.has(bayNumber),
        showBay: index === 0,
        rowSpan: tracks.length,
        cells,
      });
    });
  }
  return { columns, rows, bookingCount: cards.length };
}
