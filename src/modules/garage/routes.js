// T-23.1, US-BK-17, W-36
// Garage administrator settings routes.

import { Router } from 'express';
import { ConflictError, ValidationError } from '../../shared/errors.js';
import { consumeFlash, setFlash } from '../../shared/flash.js';
import { getSettings, listActiveBays, listActiveServices } from './service.js';

export const router = Router();

// app.js applies the staff portal, GARAGE_ADMIN and CSRF guards.

// Retrieve the current garage configuration for the settings page.
// Additional values allow validation errors and notifications to be displayed.
async function renderSettings(res, extra = {}) {
  const [settings, bays, services] = await Promise.all([
    getSettings(),
    listActiveBays(),
    listActiveServices(),
  ]);

  res.render('garage/views/settings.njk', {
    settings,
    bays,
    services,
    ...extra,
  });
}

// Preserve submitted form values when a submission is rejected.
// Only recognised schedule fields are returned to the template.
function formValues(body) {
  const days = [].concat(body.operatingWeekdays ?? []);

  return {
    operatingWeekdays: days
      .filter((day) => typeof day === 'string' && /^[1-7]$/.test(day))
      .map(Number),

    openingTime: typeof body.openingTime === 'string' ? body.openingTime : '',

    closingTime: typeof body.closingTime === 'string' ? body.closingTime : '',
  };
}

// GET /settings
// Display the current configuration and consume one-time notifications.
router.get('/', async (req, res) => {
  await renderSettings(res, {
    messages: consumeFlash(req),
  });
});

// POST /settings
// Process an administrator's operating schedule submission.
router.post('/', async (req, res) => {
  const { updateSchedule } = await import('./schedule-service.js');

  try {
    // The authenticated identity and request ID come from middleware.
    const changed = await updateSchedule(req.user, req.body, req.id);

    // Display feedback once following a successful redirect.
    setFlash(req, 'success', changed ? 'Operating hours saved.' : 'No changes were needed.');

    // Post/Redirect/Get prevents accidental form resubmission.
    return res.redirect(303, '/settings');
  } catch (err) {
    // Unexpected errors are handled by the shared error middleware.
    if (!(err instanceof ValidationError || err instanceof ConflictError)) {
      throw err;
    }

    // Return safe feedback without exposing internal exception details.
    const feedback =
      err instanceof ValidationError
        ? {
            errors: err.fields,
          }
        : {
            conflict:
              'Schedule not saved. Check for active bookings and refresh the current hours before retrying.',
          };

    // Preserve submitted values while displaying the current saved configuration.
    return renderSettings(res.status(err.status), {
      values: formValues(req.body),
      ...feedback,
    });
  }
});
