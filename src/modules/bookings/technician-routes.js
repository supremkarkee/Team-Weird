import { Router } from 'express';
import { ConflictError, ValidationError } from '../../shared/errors.js';
import { BOOKING_STATUSES } from './validation.js';
import { getTechnicianJob, listTechnicianJobs } from './technician-service.js';
import { completeTechnicianJob, getJobCompletion } from './completion-service.js';

const statusOptions = ['', ...BOOKING_STATUSES];
const statusLabels = Object.fromEntries(
  statusOptions.map((status) => {
    const label = status.toLowerCase().split('_').join(' ');
    return [status, label ? label[0].toUpperCase() + label.slice(1) : 'All statuses'];
  }),
);
const LIST = 'bookings/views/technician-jobs.njk';

/**
 * US-BK-09/10, W-26/27. app.js applies STAFF/TECHNICIAN guards and global CSRF protection.
 * @param {{db?: object, paymentDeps?: object}} [options] Connection and test-only gateway injection.
 * @returns {import('express').Router} Assigned jobs and the guarded completion action.
 */
export function createTechnicianJobsRouter({ db, paymentDeps } = {}) {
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
  async function renderJob(
    req,
    res,
    { status = 200, values = {}, errors = {}, completionError } = {},
  ) {
    const detail = await getTechnicianJob(req.params.id, req.user, { db });
    const completion = await getJobCompletion(req.params.id, req.user, { db });
    return res.status(status).render('bookings/views/technician-job.njk', {
      ...detail,
      completion,
      values,
      errors,
      completionError,
    });
  }
  router.get('/:id', (req, res) => renderJob(req, res));
  router.post('/:id/complete', async (req, res) => {
    try {
      await completeTechnicianJob(req.params.id, req.body, req.user, {
        requestId: req.id,
        paymentDeps,
      });
      return res.redirect(303, `/jobs/${req.params.id}`);
    } catch (error) {
      if (error instanceof ValidationError) {
        return renderJob(req, res, { status: 400, values: req.body, errors: error.fields });
      }
      if (error instanceof ConflictError) {
        const messages = {
          job_not_started: 'This job cannot be completed before its scheduled start time.',
          job_not_confirmed: 'Only a confirmed job can be completed.',
        };
        return renderJob(req, res, {
          status: 409,
          values: req.body,
          completionError:
            messages[error.message] ?? 'This job has changed. Refresh the page before continuing.',
        });
      }
      throw error;
    }
  });
  return router;
}
