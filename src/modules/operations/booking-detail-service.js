import { ForbiddenError } from '../../shared/errors.js';
import * as bookings from '../bookings/index.js';
import * as payments from '../payments/index.js';
import * as staff from '../staff/index.js';
import { historyForBooking, appointmentTiming } from './booking-detail-repository.js';
import { getSettings } from '../garage/index.js';

const london = new Intl.DateTimeFormat('en-GB', {
  timeZone: 'Europe/London',
  dateStyle: 'medium',
  timeStyle: 'short',
});
const label = (value) => value?.replaceAll('_', ' ').toLowerCase() || '—';

/** W-31: T-98 authorises the ID and includes T-95 vehicle data or the BR-46 note. */
export async function bookingDetail(id, actor, db) {
  if (!actor?.id || actor.role !== 'GARAGE_ADMIN') throw new ForbiddenError('wrong_role');
  const booking = await bookings.get(id, actor, { db });
  const [invoices, events, technicians, settings] = await Promise.all([
    payments.listInvoicesForBooking(booking.id, actor, { db }),
    historyForBooking(booking.id, db),
    staff.listActiveTechnicians({ db }),
    getSettings({ db }),
  ]);
  const { noShowGraceMinutes } = settings;
  const { started, due } = await appointmentTiming(booking.startAt, noShowGraceMinutes, db);
  const active = ['CONFIRMED', 'REASSIGNMENT_REQUIRED'].includes(booking.status);
  return {
    booking,
    technician:
      technicians.find((t) => t.id === booking.technicianId)?.fullName ?? 'Inactive technician',
    start: london.format(new Date(booking.startAt)),
    end: london.format(new Date(booking.endAt)),
    status: label(booking.status),
    balance: label(booking.balanceStatus),
    canMove: active && !started,
    canCancel: active,
    showNoShow: booking.status === 'CONFIRMED',
    noShowDue: due,
    noShowGraceMinutes,
    showGoodwill: ['COMPLETED', 'NO_SHOW', 'UNRESOLVED'].includes(booking.status),
    invoices: invoices.map((i) => ({
      number: i.number,
      type: label(i.documentType),
      payment: label(i.transactionType),
      amount: i.amountPence,
      issued: london.format(new Date(i.issuedAt)),
    })),
    events: events.map((e) => ({
      when: london.format(e.occurredAt),
      who:
        e.actorType === 'SYSTEM'
          ? 'System'
          : (e.actorId === actor.id ? 'You' : (e.actorId ?? 'User')) + ' · ' + label(e.actorRole),
      action: label(e.action),
      from: label(e.fromState),
      to: label(e.toState),
      reason: e.reason,
    })),
  };
}

/** US-BK-16: the public T-94 action owns all locks, timing, state changes and audit. */
export async function markAbsent(id, actor) {
  if (!actor?.id || actor.role !== 'GARAGE_ADMIN') throw new ForbiddenError('wrong_role');
  await bookings.markNoShow(id, actor);
}
