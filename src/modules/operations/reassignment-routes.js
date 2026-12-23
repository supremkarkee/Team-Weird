// T-58.3, US-BK-12, BR-35, BR-47, W-32, #96
// Protected staff routes for reassignment and rescheduling.

import { Router } from 'express';

import { requireRole } from '../../shared/auth.js';
import { requirePortal } from '../../shared/portal.js';
import { ValidationError } from '../../shared/errors.js';

import { getReassignmentOptions } from './reassignment-options.js';
import { getReschedulingOptions } from './rescheduling-options.js';

const VIEW = 'operations/views/reassignment.njk';

/**
 * Retain only expected appointment form values.
 * Prevent unexpected query fields reaching the template.
 *
 * @param {object} query Submitted query parameters.
 * @returns {{day: string, time: string}} Safe form values.
 */
function appointmentValues(query) {
  return {
    day: typeof query.day === 'string' ? query.day : '',
    time: typeof query.time === 'string' ? query.time : '',
  };
}

/**
 * Create protected W-32 booking administration routes.
 *
 * Mount at /admin/bookings after the shared authentication
 * and pending sign-in verification middleware.
 *
 * @param {{db?: object}} [options] Shared database connection.
 * @returns {import('express').Router} Protected booking router.
 */
export function createReassignmentRouter({ db } = {}) {
  const router = Router();

  // Restrict operational booking actions to garage administrators.
  router.use(requirePortal('STAFF'));
  router.use(requireRole('GARAGE_ADMIN'));

  // Prevent authenticated booking information being cached.
  router.use((_req, res, next) => {
    res.set('Cache-Control', 'private, no-store');
    next();
  });

  /**
   * W-32: display the existing appointment and free technicians.
   * Optional day and time parameters request a read-only preview.
   */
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
          alternative: null,
          values,
          errors: error.fields,
          previewRequested: true,
        });
      }
    }

    return res.render(VIEW, {
      booking: current.booking,
      availableTechnicians: current.availableTechnicians,
      alternative,
      values,
      errors: {},
      previewRequested,
    });
  });

  return router;
}
