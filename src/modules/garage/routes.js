// T-23.1, US-BK-17, W-36
// Garage administrator settings and configuration management.

import { Router } from 'express';
import { z } from 'zod';

import { ConflictError, ValidationError, NotFoundError } from '../../shared/errors.js';

import { consumeFlash, setFlash } from '../../shared/flash.js';
import { validate } from '../../shared/validate.js';
import { categories, unavailabilitySchema } from './unavailability-validation.js';
import { saveUnavailability, techniciansForForm } from './unavailability-service.js';

import { getSettings, listClosedDays } from './service.js';

import { listManagedBays, retireBay, reactivateBay } from './bay-service.js';

import { updateBookingSettings } from './booking-settings-service.js';

import { updateContactDetails } from './contact-details-service.js';

import {
  listManagedServices,
  createService,
  updateService,
  deactivateService,
  reactivateService,
} from './service-type-service.js';

export const router = Router();

// app.js applies the staff portal, GARAGE_ADMIN and CSRF guards.

async function renderUnavailability(req, res, errors = {}) {
  const technicians = await techniciansForForm(req.user);
  return res.render('garage/views/unavailability.njk', {
    technicians,
    categories,
    errors,
    values: req.body ?? {},
    messages: consumeFlash(req),
  });
}

router.get('/unavailability', (req, res) => renderUnavailability(req, res));

router.post('/unavailability', async (req, res) => {
  try {
    const input = validate(unavailabilitySchema, req.body ?? {});
    const result = await saveUnavailability(input, req.user, { requestId: req.id });
    if (!result.unverified) {
      setFlash(
        req,
        'success',
        `Unavailability saved. Bookings moved: ${result.moved}. Flagged for reassignment: ${result.flagged}.`,
      );
    } else {
      // Only the server-generated correlation ID and the error's class and code; no
      // message, form or booking data.
      console.error({
        event: 'garage.reassignment_unverified',
        requestId: req.id,
        ...result.cause,
      });
      setFlash(
        req,
        'warning',
        'Unavailability saved. Booking reassignment could not be verified. Some bookings may already have changed. Review the schedule before taking further action.',
      );
    }
    return res.redirect(303, '/settings/unavailability');
  } catch (error) {
    if (!(error instanceof ValidationError)) throw error;
    return renderUnavailability(req, res.status(400), error.fields);
  }
});

// Only recognised settings operations may be submitted.
const actionSchema = z
  .enum([
    'schedule',
    'close',
    'reopen',
    'retireBay',
    'reactivateBay',
    'createService',
    'updateService',
    'deactivateService',
    'reactivateService',
    'updateBookingSettings',
    'updateContactDetails',
  ])
  .default('schedule');

// Retrieve the complete garage configuration for W-36.
async function renderSettings(req, res, extra = {}) {
  const [settings, managedBays, catalogue, closures] = await Promise.all([
    getSettings(),
    listManagedBays(req.user),
    listManagedServices(req.user),
    listClosedDays('0001-01-01', '9999-12-31'),
  ]);

  // CFG-08: Capacity is determined by active physical bays.
  const bays = managedBays.filter((bay) => bay.isActive);

  return res.render('garage/views/settings-page.njk', {
    settings,
    bays,
    managedBays,
    services: catalogue.filter((service) => service.isActive),
    catalogue: catalogue.map((service) => ({
      ...service,
      price:
        String(Math.floor(service.pricePence / 100)) +
        '.' +
        String(service.pricePence % 100).padStart(2, '0'),
    })),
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

// Preserve only recognised booking configuration fields.
function bookingFormValues(body) {
  return {
    depositPercent: text(body.depositPercent),
    maxActiveBookings: text(body.maxActiveBookings),
    maxCheckoutHolds: text(body.maxCheckoutHolds),
    noShowGraceMinutes: text(body.noShowGraceMinutes),
  };
}

// T-23.2: preserve only the three contact fields after a validation failure.
function contactFormValues(body) {
  return {
    contactPhone: text(body.contactPhone),
    contactEmail: text(body.contactEmail),
    contactAddress: text(body.contactAddress),
  };
}

// GET /settings
// Display the configuration and one-time notifications.
router.get('/', async (req, res) => {
  return renderSettings(req, res, {
    messages: consumeFlash(req),
  });
});

// CFG-11, CFG-13, CFG-14 and CFG-15.
// Process booking restriction and deposit configuration.
async function saveBookingSettings(req, res) {
  try {
    // Administrator identity and request ID originate from middleware.
    const changed = await updateBookingSettings(req.user, req.body, req.id);

    setFlash(req, 'success', changed ? 'Booking settings saved.' : 'No changes were needed.');

    // Post/Redirect/Get prevents accidental form resubmission.
    return res.redirect(303, '/settings');
  } catch (err) {
    // Unexpected database and audit failures are handled centrally.
    if (!(err instanceof ValidationError)) {
      throw err;
    }

    // Preserve submitted values and display field-specific feedback.
    return renderSettings(req, res.status(err.status), {
      bookingValues: bookingFormValues(req.body),
      bookingErrors: err.fields,
    });
  }
}

// T-23.2, US-PUB-01, BR-25: process the garage contact details.
async function saveContactDetails(req, res) {
  try {
    const changed = await updateContactDetails(req.user, req.body, req.id);

    setFlash(req, 'success', changed ? 'Contact details saved.' : 'No changes were needed.');

    return res.redirect(303, '/settings');
  } catch (err) {
    if (!(err instanceof ValidationError)) {
      throw err;
    }

    return renderSettings(req, res.status(err.status), {
      contactValues: contactFormValues(req.body),
      contactErrors: err.fields,
    });
  }
}

// CFG-03: Process closure and reopening submissions.
async function saveClosure(req, res, action) {
  const { closeDay, reopenDay } = await import('./closure-service.js');

  const closing = action === 'close';

  const update = closing ? closeDay : reopenDay;

  try {
    const changed = await update(req.user, req.body, req.id);

    const success = closing ? 'Garage closure saved.' : 'Garage date reopened.';

    const unchanged = closing ? 'This date is already closed.' : 'This date is already open.';

    setFlash(req, 'success', changed ? success : unchanged);

    return res.redirect(303, '/settings');
  } catch (err) {
    if (!(err instanceof ValidationError || err instanceof ConflictError)) {
      throw err;
    }

    return renderSettings(req, res.status(err.status), {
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

// CFG-08: Process physical bay retirement and reactivation.
async function saveBay(req, res, action) {
  const retiring = action === 'retireBay';

  const update = retiring ? retireBay : reactivateBay;

  try {
    // Obtain the administrator identity from the authenticated
    // session and the request identifier from middleware.
    const changed = await update(req.user, req.body, req.id);

    const success = retiring ? 'Garage bay retired.' : 'Garage bay reactivated.';

    const unchanged = retiring
      ? 'This garage bay is already retired.'
      : 'This garage bay is already active.';

    setFlash(req, 'success', changed ? success : unchanged);

    // Post/Redirect/Get prevents accidental resubmission.
    return res.redirect(303, '/settings');
  } catch (err) {
    if (!(
      err instanceof ValidationError ||
      err instanceof ConflictError ||
      err instanceof NotFoundError
    )) {
      throw err;
    }

    let bayError = 'Select a valid garage bay.';

    // BR-31: Existing active bookings must remain protected.
    if (err instanceof ConflictError) {
      bayError = 'This bay cannot be retired because an active booking depends on it.';
    }

    if (err instanceof NotFoundError) {
      bayError = 'The selected garage bay does not exist.';
    }

    return renderSettings(req, res.status(err.status), {
      bayError,
    });
  }
}

// US-BK-17: only dispatch actions accepted by actionSchema.
const serviceActions = new Map([
  ['createService', [createService, 'Service created.']],
  ['updateService', [updateService, 'Service updated.']],
  ['deactivateService', [deactivateService, 'Service deactivated.']],
  ['reactivateService', [reactivateService, 'Service reactivated.']],
]);

async function saveService(req, res, action) {
  const [save, message] = serviceActions.get(action);

  try {
    const changed = await save(req.user, req.body, req.id);

    setFlash(req, 'success', changed ? message : 'No changes were needed.');

    return res.redirect(303, '/settings');
  } catch (err) {
    if (!(err instanceof ValidationError || err instanceof NotFoundError)) {
      throw err;
    }

    const creating = action === 'createService';
    const editing = action === 'updateService';
    const id = creating ? 'new' : text(req.body.serviceId).toLowerCase();

    let serviceFeedback;

    if (err instanceof NotFoundError || (!creating && !z.string().uuid().safeParse(id).success)) {
      serviceFeedback = 'Select an existing service and try again.';
    } else if (action === 'reactivateService') {
      serviceFeedback =
        'Service could not be reactivated. Check that the deposit and balance are both above zero.';
    } else {
      serviceFeedback = Object.values(err.fields).join(' ') || 'Check the service details.';
    }

    return renderSettings(req, res.status(err.status), {
      serviceFeedback,
      serviceFormId: creating || editing ? id : null,
      serviceValues: {
        name: text(req.body.name),
        description: text(req.body.description),
        durationMinutes: text(req.body.durationMinutes),
        price: text(req.body.price),
      },
    });
  }
}

// POST /settings
// Process authorised garage configuration submissions.
router.post('/', async (req, res) => {
  const action = actionSchema.safeParse(req.body?.action);

  // Reject unsupported operations.
  if (!action.success || !req.body) {
    return res.sendStatus(400);
  }

  // CFG-11, CFG-13, CFG-14 and CFG-15.
  if (action.data === 'updateBookingSettings') {
    return saveBookingSettings(req, res);
  }

  // T-23.2: garage contact details.
  if (action.data === 'updateContactDetails') {
    return saveContactDetails(req, res);
  }

  // US-BK-17: Service management operations.
  if (serviceActions.has(action.data)) {
    return saveService(req, res, action.data);
  }

  // CFG-03: Garage closure operations.
  if (action.data === 'close' || action.data === 'reopen') {
    return saveClosure(req, res, action.data);
  }

  // CFG-08: Physical bay operations.
  if (action.data === 'retireBay' || action.data === 'reactivateBay') {
    return saveBay(req, res, action.data);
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

    return renderSettings(req, res.status(err.status), {
      values: formValues(req.body),
      ...feedback,
    });
  }
});
