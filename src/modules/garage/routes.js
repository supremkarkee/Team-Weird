// T-23.1, US-BK-17, W-36
// Garage administrator settings and closure management routes.

import { Router } from 'express';
import { z } from 'zod';

import { ConflictError, ValidationError } from '../../shared/errors.js';

import { consumeFlash, setFlash } from '../../shared/flash.js';

import { getSettings, listActiveBays, listActiveServices, listClosedDays } from './service.js';

export const router = Router();

// app.js applies the staff portal, GARAGE_ADMIN and CSRF guards.

// Only recognised settings operations may be submitted.
// Existing schedule forms do not supply an action field.
const actionSchema = z.enum(['schedule', 'close', 'reopen']).default('schedule');

// Retrieve the configuration and closure records for W-36.
async function renderSettings(res, extra = {}) {
  const [settings, bays, services, closures] = await Promise.all([
    getSettings(),
    listActiveBays(),
    listActiveServices(),
    listClosedDays('0001-01-01', '9999-12-31'),
  ]);

  return res.render('garage/views/settings-page.njk', {
    settings,
    bays,
    services,
    closures,
    ...extra,
  });
}

// Only preserve string values when redisplaying submitted forms.
function text(value) {
  return typeof value === 'string' ? value : '';
}

// Preserve submitted operating hours following validation failure.
function formValues(body) {
  const days = [].concat(body.operatingWeekdays ?? []);

  return {
    operatingWeekdays: days.filter((day) => /^[1-7]$/.test(text(day))).map(Number),

    openingTime: text(body.openingTime),

    closingTime: text(body.closingTime),
  };
}

// GET /settings
// Display the current configuration and one-time notifications.
router.get('/', async (req, res) => {
  await renderSettings(res, {
    messages: consumeFlash(req),
  });
});

// CFG-03: Process closure and reopening submissions.
async function saveClosure(req, res, action) {
  const { closeDay, reopenDay } = await import('./closure-service.js');

  const closing = action === 'close';

  const update = closing ? closeDay : reopenDay;

  try {
    // Administrator identity and request ID come from middleware.
    const changed = await update(req.user, req.body, req.id);

    const success = closing ? 'Garage closure saved.' : 'Garage date reopened.';

    const unchanged = closing ? 'This date is already closed.' : 'This date is already open.';

    setFlash(req, 'success', changed ? success : unchanged);

    // Post/Redirect/Get prevents duplicate form submissions.
    return res.redirect(303, '/settings');
  } catch (err) {
    // Unexpected errors are processed by shared error middleware.
    if (!(err instanceof ValidationError || err instanceof ConflictError)) {
      throw err;
    }

    // BR-31: Explain rejected changes without exposing internal errors.
    return renderSettings(res.status(err.status), {
      closureValues: {
        day: text(req.body.day),
        closureReason: text(req.body.closureReason),
      },

      closureError:
        err instanceof ConflictError
          ? 'This date cannot be closed because an active booking depends on it.'
          : 'Check the closure date and reason and try again.',
    });
  }
}

// POST /settings
// Process operating hours, closure and reopening submissions.
router.post('/', async (req, res) => {
  const action = actionSchema.safeParse(req.body?.action);

  // Reject unsupported operations.
  if (!action.success || !req.body) {
    return res.sendStatus(400);
  }

  // Send closure operations to the closure service.
  if (action.data !== 'schedule') {
    return saveClosure(req, res, action.data);
  }

  // Existing operating schedule functionality.
  const { updateSchedule } = await import('./schedule-service.js');

  try {
    const changed = await updateSchedule(req.user, req.body, req.id);

    setFlash(req, 'success', changed ? 'Operating hours saved.' : 'No changes were needed.');

    return res.redirect(303, '/settings');
  } catch (err) {
    if (!(err instanceof ValidationError || err instanceof ConflictError)) {
      throw err;
    }

    const feedback =
      err instanceof ValidationError
        ? {
            errors: err.fields,
          }
        : {
            conflict:
              'Schedule not saved. Check for active bookings and refresh the current hours before retrying.',
          };

    return renderSettings(res.status(err.status), {
      values: formValues(req.body),
      ...feedback,
    });
  }
});
