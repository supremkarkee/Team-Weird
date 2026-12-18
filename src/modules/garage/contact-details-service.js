// T-23.2, US-PUB-01, BR-25, W-36: update the garage's contact details.
import { record } from '../../shared/audit.js';
import { withTransaction } from '../../shared/db.js';
import { ForbiddenError } from '../../shared/errors.js';
import { validate } from '../../shared/validate.js';

import { saveContactDetails } from './contact-details-repository.js';
import { contactDetailsSchema } from './contact-details-validation.js';
import { lockConfig } from './schedule-repository.js';
import { getSettings } from './service.js';

/**
 * Save the garage's phone, email and address. Only changed fields are written
 * to the audit event, and nothing is saved or audited when nothing changed.
 *
 * @param {{ id: string, role: string }} actor Authenticated session user.
 * @param {object} form Raw submitted form fields.
 * @param {string} requestId Request identifier for audit logging.
 * @returns {Promise<boolean>} True when the contact details changed.
 */
export async function updateContactDetails(actor, form, requestId) {
  // Defence in depth: app.js already limits /settings to the garage admin.
  if (!actor?.id || actor.role !== 'GARAGE_ADMIN') {
    throw new ForbiddenError();
  }

  const next = validate(contactDetailsSchema, form);

  return withTransaction(async (db) => {
    // The other settings sections lock the same row, so saves never overlap.
    await lockConfig(db);
    const current = await getSettings({ db });

    // ERD §7: details holds non-secret changed fields only.
    const details = {};
    for (const [key, value] of Object.entries(next)) {
      if (current[key] !== value) {
        details[key] = { from: current[key], to: value };
      }
    }

    if (Object.keys(details).length === 0) return false;

    await saveContactDetails(next, actor.id, db);
    // An audit failure rolls the change back.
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
