// T-23.1, US-BK-17: CFG-11, CFG-13, CFG-14 and CFG-15.
import { record } from '../../shared/audit.js';
import { withTransaction } from '../../shared/db.js';
import { ForbiddenError, ValidationError } from '../../shared/errors.js';
import { hasChargeableDeposit } from '../../shared/money.js';
import { validate } from '../../shared/validate.js';

import { lockConfig } from './schedule-repository.js';
import { getSettings, listActiveServices } from './service.js';
import { bookingSettingsSchema } from './booking-settings-validation.js';
import { saveBookingSettings } from './booking-settings-repository.js';

export async function updateBookingSettings(actor, form, requestId) {
  if (!actor?.id || actor.role !== 'GARAGE_ADMIN') {
    throw new ForbiddenError();
  }

  const next = validate(bookingSettingsSchema, form);

  return withTransaction(async (db) => {
    // Service creation, editing and reactivation lock this same row first.
    await lockConfig(db);
    const current = await getSettings({ db });
    const details = {};

    for (const [key, value] of Object.entries(next)) {
      if (current[key] !== value) {
        details[key] = { from: current[key], to: value };
      }
    }

    if (Object.keys(details).length === 0) return false;

    // EC-26: rounding must leave at least 1p for each payment.
    if (details.depositPercent) {
      const services = await listActiveServices({ db });
      const invalid = services.some(
        (item) => !hasChargeableDeposit(item.pricePence, next.depositPercent),
      );
      if (invalid) {
        throw new ValidationError({
          depositPercent:
            'Choose a percentage that leaves at least 1p for both the deposit and balance on every active service.',
        });
      }
    }

    await saveBookingSettings(next, actor.id, db);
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
