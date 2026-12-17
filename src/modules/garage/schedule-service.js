// T-23.1, US-BK-17, W-36
// Business rules for updating garage operating days and hours.

import { withTransaction } from '../../shared/db.js';
import { ConflictError, ForbiddenError } from '../../shared/errors.js';
import { validate } from '../../shared/validate.js';
import { record } from '../../shared/audit.js';
import { hasActiveBookingsAffecting } from '../bookings/index.js';

import { getSettings, listActiveBays, lockDays, lockBays } from './service.js';

import { operatingHoursSchema } from './validation.js';

import { scheduleDays, lockConfig, saveSchedule } from './schedule-repository.js';

// CFG-02: ISO weekday numbers correspond to Monday through Sunday.
const days = ['MON', 'TUE', 'WED', 'THU', 'FRI', 'SAT', 'SUN'];

// Convert validated ISO weekdays into the format used by garage_config.
function scheduleFields(value) {
  return {
    operatingDays: value.operatingWeekdays.map((day) => days[day - 1]).join(','),
    openingTime: value.openingTime,
    closingTime: value.closingTime,
  };
}

/**
 * US-BK-17: Update the garage operating schedule.
 *
 * The authenticated administrator must come from the session.
 * Submitted form fields are validated before database changes.
 *
 * @param {{id: string, role: string}} actor Authenticated session user.
 * @param {object} form Raw submitted form fields.
 * @param {string} requestId Request identifier for audit logging.
 * @returns {Promise<boolean>} True when the schedule was changed.
 */
export async function updateSchedule(actor, form, requestId) {
  // Defence in depth: enforce administrator access within the service.
  if (!actor?.id || actor.role !== 'GARAGE_ADMIN') {
    throw new ForbiddenError();
  }

  // CFG-02, CFG-04, CFG-05, CFG-06 and EC-30.
  const proposed = validate(operatingHoursSchema, form);

  return withTransaction(async (db) => {
    // BR-12: Lock calendar days before locking garage bays.
    const dates = await scheduleDays(db);

    await lockDays(dates, { db });

    const bays = await listActiveBays({ db });

    if (bays.length) {
      await lockBays(
        bays.map((bay) => bay.bayNumber),
        { db },
      );
    }

    // Prevent simultaneous changes to the garage configuration.
    await lockConfig(db);

    // Refuse the operation if the booking window changed while waiting.
    if ((await scheduleDays(db)).join() !== dates.join()) {
      throw new ConflictError('The booking window changed. Please retry.');
    }

    // Read the current configuration under the acquired locks.
    const before = scheduleFields(await getSettings({ db }));
    const after = scheduleFields(proposed);

    // ERD Section 7: Record only fields that actually changed.
    const details = {};

    for (const key of Object.keys(after)) {
      if (before[key] !== after[key]) {
        details[key] = {
          from: before[key],
          to: after[key],
        };
      }
    }

    // Avoid unnecessary database writes and duplicate audit events.
    if (!Object.keys(details).length) {
      return false;
    }

    // BR-31: Refuse a schedule that would invalidate an active booking.
    if (await hasActiveBookingsAffecting(proposed, { db })) {
      throw new ConflictError('An active booking depends on the current schedule.');
    }

    // Apply the validated change using the same transaction.
    await saveSchedule(after, actor.id, db);

    // Record the administrator and changed configuration fields.
    // Audit failure must also roll back the configuration change.
    await record(
      {
        actorType: 'USER',
        actorUserId: actor.id,
        actorRoleSnapshot: actor.role,
        action: 'CONFIG_CHANGED',
        entityType: 'GARAGE_CONFIG',
        requestId,
        details,
      },
      db,
    );

    return true;
  });
}
