import { Router } from 'express';
import { ValidationError } from '../../shared/errors.js';
import { BOOKING_STATUSES } from './validation.js';
import { getTechnicianJob, listTechnicianJobs } from './technician-service.js';

const statusOptions = ['', ...BOOKING_STATUSES];
const statusLabels = Object.fromEntries(
  statusOptions.map((status) => {
    const label = status.toLowerCase().split('_').join(' ');
    return [status, label ? label[0].toUpperCase() + label.slice(1) : 'All statuses'];
  }),
);
const LIST = 'bookings/views/technician-jobs.njk';

/**
 * US-BK-09, W-26 and the read-only part of W-27. app.js applies STAFF/TECHNICIAN guards.
 * @param {{db?: object}} [options] Shared database connection supplied by createApp().
 * @returns {import('express').Router} Read-only /jobs routes; no completion or payment actions.
 */
export function createTechnicianJobsRouter({ db } = {}) {
  const router = Router();
  router.use((_req, res, next) => {
    // AC2: a fresh load must re-check assignment rather than reuse a cached job page.
    res.set('Cache-Control', 'private, no-store');
    next();
  });
  router.get('/', async (req, res) => {
    try {
      const page = await listTechnicianJobs(req.query, req.user, { db });
      return res.render(LIST, {
        page,
        values: { day: page.day, status: page.status ?? '' },
        errors: {},
        statusOptions,
        statusLabels,
      });
    } catch (error) {
      if (!(error instanceof ValidationError)) throw error;
      return res.status(400).render(LIST, {
        values: req.query,
        errors: error.fields,
        statusOptions,
        statusLabels,
      });
    }
  });
  router.get('/:id', async (req, res) => {
    res.render(
      'bookings/views/technician-job.njk',
      await getTechnicianJob(req.params.id, req.user, { db }),
    );
  });
  return router;
}
