import { ForbiddenError } from '../../shared/errors.js';
import { validate } from '../../shared/validate.js';
import * as bookings from '../bookings/index.js';
import * as payments from '../payments/index.js';
import { currentGarageDay, todayInLondon } from './repository.js';
import { dayScheduleSchema } from './validation.js';
import { buildScheduleGrid } from './schedule-grid.js';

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

async function defaultReaders() {
  const [garage, bookings, staff] = await Promise.all([
    import('../garage/index.js'),
    import('../bookings/index.js'),
    import('../staff/index.js'),
  ]);
  return { garage, bookings, staff, currentDay: currentGarageDay };
}

/**
 * W-29 (US-BK-11/12): read one day's schedule as GARAGE_ADMIN. Identities come
 * from req.user; other modules are accessed only through their public interfaces.
 * @param {object} query Optional day selector; validated before any database read.
 * @param {{id: string, role: string}} actor Trusted session identity.
 * @param {{db?: object, readers?: object}} [options] Existing connection; readers are test injection only.
 * @returns {Promise<object>} View model with required staff names, without customer/payment details.
 */
export async function loadDaySchedule(query, actor, { db, readers } = {}) {
  if (actor?.role !== 'GARAGE_ADMIN' || typeof actor.id !== 'string') {
    throw new ForbiddenError('wrong_role');
  }
  const input = validate(dayScheduleSchema, query ?? {});
  const source = readers ?? (await defaultReaders());
  const settings = await source.garage.getSettings({ db });
  const day = input.day ?? (await source.currentDay(settings.timeZone, { db }));
  const date = new Date(`${day}T12:00:00Z`);
  const weekday = date.getUTCDay() || 7;
  const closures = await source.garage.listClosedDays(day, day, { db });
  const closure = closures.find((item) => item.day === day);
  const dayLabel = new Intl.DateTimeFormat('en-GB', {
    timeZone: 'UTC',
    dateStyle: 'full',
  }).format(date);
  const page = { day, dayLabel, timeZone: settings.timeZone };
  if (closure || !settings.operatingWeekdays.includes(weekday)) {
    return {
      ...page,
      closed: true,
      closureReason: closure?.closureReason ?? 'The garage does not open on this weekday.',
    };
  }
  const [bays, bookings, technicians] = await Promise.all([
    source.garage.listActiveBays({ db }),
    source.bookings.find({ fromDay: day, toDay: day }, actor, { db }),
    source.staff.listActiveTechnicians({ db }),
  ]);
  return {
    ...page,
    closed: false,
    ...buildScheduleGrid({ settings, bays, bookings, technicians }),
  };
}
