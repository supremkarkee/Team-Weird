import * as bookings from '../bookings/index.js';
import * as staff from '../staff/index.js';
import * as garage from '../garage/index.js';
import { ForbiddenError, ValidationError } from '../../shared/errors.js';
import { validate } from '../../shared/validate.js';
import { searchSchema, statuses } from './booking-search-validation.js';

const clock = new Intl.DateTimeFormat('en-GB', {
  timeZone: 'Europe/London',
  hour: '2-digit',
  minute: '2-digit',
});

/** US-GAD-01: T-98 owns the parameterised AND search and BR-36 ordering. */
export async function searchBookings(query, actor, db) {
  if (!actor?.id || actor.role !== 'GARAGE_ADMIN') throw new ForbiddenError('wrong_role');
  const [technicians, bays] = await Promise.all([
    staff.listActiveTechnicians({ db }),
    garage.listActiveBays({ db }),
  ]);
  const choices = { technicians, bays, statuses };
  try {
    const filters = validate(searchSchema, query);
    const matches = await bookings.find(filters, actor, { db });
    const names = new Map(technicians.map((t) => [t.id, t.fullName]));
    const rows = matches.map((b) => ({
      id: b.id,
      day: b.day,
      time: clock.format(new Date(b.startAt)),
      registration: b.registrationSnapshot ?? '—',
      service: b.serviceNameSnapshot,
      technician: names.get(b.technicianId) ?? 'Inactive technician',
      bay: b.bayNumber,
      status: b.status.replaceAll('_', ' '),
      balance: b.balanceStatus.replaceAll('_', ' '),
    }));
    return { ...choices, rows, values: filters };
  } catch (error) {
    if (!(error instanceof ValidationError)) throw error;
    const values = Object.fromEntries(
      Object.keys(searchSchema.shape)
        .filter((key) => typeof query[key] === 'string')
        .map((key) => [key, query[key]]),
    );
    return { ...choices, values, errors: error.fields };
  }
}
