import { Router } from 'express';
import { ValidationError } from '../../shared/errors.js';
import { loadDaySchedule } from './service.js';

/**
 * W-29 read-only route. app.js mounts the staff-portal and GARAGE_ADMIN guards first.
 * @param {{db?: object}} [options] Shared database connection supplied by createApp().
 * @returns {import('express').Router}
 */
export function createDayScheduleRouter({ db } = {}) {
  const router = Router();
  router.get('/', async (req, res) => {
    try {
      const schedule = await loadDaySchedule(req.query, req.user, { db });
      return res.render('operations/views/day-schedule.njk', {
        schedule,
        values: { day: schedule.day },
        errors: {},
      });
    } catch (error) {
      if (!(error instanceof ValidationError)) throw error;
      return res.status(400).render('operations/views/day-schedule.njk', {
        values: req.query,
        errors: error.fields,
      });
    }
  });
  return router;
}
