// T-58.3, US-BK-12, BR-35, BR-44, BR-47, W-32, #96
// Protected staff routes for reassignment and rescheduling.

import { Router } from 'express';

import { requireRole } from '../../shared/auth.js';
import { requirePortal } from '../../shared/portal.js';

import { ConflictError, ValidationError } from '../../shared/errors.js';

import { consumeFlash, setFlash } from '../../shared/flash.js';

import { getReassignmentOptions } from './reassignment-options.js';
import { getReschedulingOptions } from './rescheduling-options.js';

import { reassignBooking } from './reassignment-service.js';
import { rescheduleBooking } from './rescheduling-service.js';

const VIEW = 'operations/views/reassignment.njk';

/**
 * Retain only expected appointment form values.
 *
 * @param {object} input Submitted appointment data.
 * @returns {object} Selected appointment values.
 */
function appointmentValues(input = {}) {
  return {
    day: typeof input.day === 'string' ? input.day : '',
    time: typeof input.time === 'string' ? input.time : '',
  };
}

/**
 * Preserve permitted form values after rejected submissions.
 *
 * @param {object} input Submitted form data.
 * @returns {object} Restricted form values.
 */
function submittedValues(input = {}) {
  return {
    ...appointmentValues(input),
    technicianId: typeof input.technicianId === 'string' ? input.technicianId : '',
    reason: typeof input.reason === 'string' ? input.reason : '',
  };
}

/**
 * Convert recognised booking conflicts into safe user messages.
 *
 * @param {Error} error Booking conflict.
 * @returns {string} User-facing error message.
 */
function conflictMessage(error) {
  switch (error.message) {
    case 'technician_not_free':
      return 'The selected technician is no longer available. Choose another technician.';

    case 'slot_taken':
      return 'No bay is available at the selected time. Choose another appointment.';

    case 'started':
      return 'This appointment has already started and cannot be changed.';

    case 'not_movable':
      return 'This booking can no longer be reassigned or rescheduled.';

    case 'booking_changed':
      return 'This booking has changed. Refresh the page and try again.';

    default:
      return 'The booking could not be updated. Check availability and try again.';
  }
}

/**
 * Prepare field-level validation or conflict feedback.
 *
 * @param {Error} error Expected submission error.
 * @returns {object} User-facing validation fields.
 */
function submissionErrors(error) {
  if (error instanceof ConflictError) {
    if (error.message === 'technician_not_free') {
      return { technicianId: conflictMessage(error) };
    }

    return { form: conflictMessage(error) };
  }

  const fields = { ...error.fields };

  if (fields.startAt) {
    fields.time = fields.startAt;
    delete fields.startAt;
  }

  return fields;
}

/**
 * Render the booking form following a rejected submission.
 * Unexpected failures propagate to the shared error handler.
 *
 * @param {object} req Express request.
 * @param {object} res Express response.
 * @param {Error} error Submission error.
 * @param {string} action Submitted operation.
 * @param {object} db Shared database connection.
 */
async function renderSubmissionError(req, res, error, action, db) {
  if (!(error instanceof ValidationError) && !(error instanceof ConflictError)) {
    throw error;
  }

  const values = submittedValues(req.body ?? {});
  const errors = submissionErrors(error);

  const status = error instanceof ConflictError ? 409 : 400;

  const previewRequested = action === 'reschedule';

  let current;

  try {
    current = await getReassignmentOptions(req.params.bookingId, req.user, { db });
  } catch (lookupError) {
    if (!(lookupError instanceof ConflictError)) {
      throw lookupError;
    }

    return res.status(409).render(VIEW, {
      booking: null,
      availableTechnicians: [],
      alternative: null,
      values,
      errors: { form: conflictMessage(lookupError) },
      messages: consumeFlash(req),
      previewRequested: false,
      action,
    });
  }

  let alternative = null;

  if (previewRequested && values.day && values.time) {
    try {
      alternative = await getReschedulingOptions(
        req.params.bookingId,
        {
          day: values.day,
          time: values.time,
        },
        req.user,
        { db },
      );
    } catch (previewError) {
      if (previewError instanceof ValidationError) {
        Object.assign(errors, previewError.fields);
      } else if (previewError instanceof ConflictError) {
        errors.form = conflictMessage(previewError);
      } else {
        throw previewError;
      }
    }
  }

  return res.status(status).render(VIEW, {
    booking: current.booking,
    availableTechnicians: current.availableTechnicians,
    currentTechnicianName: current.currentTechnicianName,
    alternative,
    values,
    errors,
    messages: consumeFlash(req),
    previewRequested,
    action,
  });
}

/**
 * Create protected W-32 booking administration routes.
 *
 * Mount at /admin/bookings after shared authentication,
 * sign-in verification and synchroniser-token protection.
 *
 * @param {{db?: object}} [options] Shared database connection.
 * @returns {import('express').Router} Protected booking router.
 */
export function createReassignmentRouter({ db } = {}) {
  const router = Router();

  router.use(requirePortal('STAFF'));
  router.use(requireRole('GARAGE_ADMIN'));

  router.use((_req, res, next) => {
    res.set('Cache-Control', 'private, no-store');

    // BR-45: present appointment times in Europe/London.
    // Display ISO calendar dates using UK conventions.
    res.locals.formatGarageDate = (day) =>
      new Intl.DateTimeFormat('en-GB', {
        timeZone: 'UTC',
        day: 'numeric',
        month: 'long',
        year: 'numeric',
      }).format(new Date(day + 'T00:00:00Z'));

    // Calculate duration from the trusted booking timestamps.
    res.locals.bookingDurationMinutes = (startAt, endAt) =>
      (new Date(endAt).getTime() - new Date(startAt).getTime()) / 60000;

    res.locals.formatGarageTime = (instant) =>
      new Intl.DateTimeFormat('en-GB', {
        timeZone: 'Europe/London',
        hour: '2-digit',
        minute: '2-digit',
        hourCycle: 'h23',
      }).format(new Date(instant));
    next();
  });

  // W-32: display existing and alternative appointment options.
  router.get('/:bookingId/reassign', async (req, res) => {
    const { bookingId } = req.params;
    const actor = req.user;

    const current = await getReassignmentOptions(bookingId, actor, { db });

    const values = appointmentValues(req.query);

    const previewRequested = Object.hasOwn(req.query, 'day') || Object.hasOwn(req.query, 'time');

    let alternative = null;

    if (previewRequested) {
      try {
        alternative = await getReschedulingOptions(
          bookingId,
          {
            day: req.query.day,
            time: req.query.time,
          },
          actor,
          { db },
        );
      } catch (error) {
        if (!(error instanceof ValidationError)) {
          throw error;
        }

        return res.status(400).render(VIEW, {
          booking: current.booking,
          availableTechnicians: current.availableTechnicians,
          currentTechnicianName: current.currentTechnicianName,
          alternative: null,
          values,
          errors: error.fields,
          messages: consumeFlash(req),
          previewRequested: true,
          action: 'preview',
        });
      }
    }

    return res.render(VIEW, {
      booking: current.booking,
      availableTechnicians: current.availableTechnicians,
      currentTechnicianName: current.currentTechnicianName,
      alternative,
      values,
      errors: {},
      messages: consumeFlash(req),
      previewRequested,
      action: previewRequested ? 'preview' : null,
    });
  });

  // US-BK-12: reassign without changing the appointment time.
  router.post('/:bookingId/reassign', async (req, res) => {
    const { bookingId } = req.params;

    try {
      await reassignBooking(bookingId, req.body, req.user);
    } catch (error) {
      return renderSubmissionError(req, res, error, 'reassign', db);
    }

    setFlash(req, 'success', 'The technician has been reassigned successfully.');

    return res.redirect(303, `${req.baseUrl}/${encodeURIComponent(bookingId)}/reassign`);
  });

  // US-BK-12: move a booking to a different appointment.
  router.post('/:bookingId/reschedule', async (req, res) => {
    const { bookingId } = req.params;

    try {
      await rescheduleBooking(bookingId, req.body, req.user);
    } catch (error) {
      return renderSubmissionError(req, res, error, 'reschedule', db);
    }

    setFlash(req, 'success', 'The booking has been rescheduled successfully.');

    return res.redirect(303, `${req.baseUrl}/${encodeURIComponent(bookingId)}/reassign`);
  });

  return router;
}
