import { ForbiddenError } from '../../shared/errors.js';
import * as bookings from '../bookings/index.js';
import * as payments from '../payments/index.js';
import { todayInLondon } from './repository.js';

const time = new Intl.DateTimeFormat('en-GB', {
  timeZone: 'Europe/London',
  hour: '2-digit',
  minute: '2-digit',
});
const date = new Intl.DateTimeFormat('en-GB', {
  timeZone: 'Europe/London',
  day: 'numeric',
  month: 'short',
  year: 'numeric',
});

// Only operational display fields reach the template, never raw IDs or payment rows.
function displayBooking(booking) {
  const start = new Date(booking.startAt);
  return {
    date: date.format(start),
    time: time.format(start) + '–' + time.format(new Date(booking.endAt)),
    service: booking.serviceNameSnapshot,
    registration: booking.registrationSnapshot ?? '—',
    bay: booking.bayNumber,
    status: booking.status.replaceAll('_', ' ').toLowerCase(),
  };
}

/** W-28, US-BK-12: read the dashboard for a trusted staff session. */
export async function getDashboard(actor, db) {
  if (!actor?.id || actor.role !== 'GARAGE_ADMIN') throw new ForbiddenError('wrong_role');
  const today = await todayInLondon(db);
  // BR-36: find already returns flagged bookings soonest first across all days.
  // Any failed read must reach the shared error handler, not become an empty queue.
  const [flagged, schedule, balances, refunds] = await Promise.all([
    bookings.find({ status: 'REASSIGNMENT_REQUIRED' }, actor, { db }),
    bookings.find({ fromDay: today, toDay: today }, actor, { db }),
    payments.listOutstandingBalances(actor, { db }),
    payments.listFailedRefunds(actor, { db }),
  ]);
  // The separate schedule is chronological, even when a later slot is flagged.
  schedule.sort((a, b) => Date.parse(a.startAt) - Date.parse(b.startAt));
  return {
    today: date.format(new Date(today + 'T12:00:00Z')),
    flagged: flagged.map(displayBooking),
    schedule: schedule.map(displayBooking),
    outstandingCount: balances.length,
    failedCount: refunds.length,
  };
}
