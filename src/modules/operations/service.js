import { ForbiddenError } from '../../shared/errors.js';
import { validate } from '../../shared/validate.js';
import { dayScheduleSchema } from './validation.js';
import { currentGarageDay } from './repository.js';
import { buildScheduleGrid } from './schedule-grid.js';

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
