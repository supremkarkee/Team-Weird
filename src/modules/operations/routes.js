import { getPayments } from './payments-service.js';
import { Router } from 'express';
import { recordExternalRefund } from '../payments/index.js';
import { consumeFlash, setFlash } from '../../shared/flash.js';
import { requireRole } from '../../shared/auth.js';
import { requirePortal } from '../../shared/portal.js';
import { ConflictError, ValidationError } from '../../shared/errors.js';
import { getDashboard, loadDaySchedule } from './service.js';

/** W-28: leave other roles and the customer portal to their existing home handlers. */
export function createDashboardRouter(db) {
  const router = Router();
  router.get(
    '/',
    (req, res, next) => {
      if (req.portal !== 'STAFF' || req.user?.role !== 'GARAGE_ADMIN') return next('route');
      next();
    },
    requirePortal('STAFF'),
    requireRole('GARAGE_ADMIN'),
    async (req, res) => {
      res.set('Cache-Control', 'private, no-store');
      res.render('operations/views/dashboard.njk', await getDashboard(req.user, db));
    },
  );
  router.get(
    '/admin/payments',
    requirePortal('STAFF'),
    requireRole('GARAGE_ADMIN'),
    async (req, res) => {
      res.set('Cache-Control', 'private, no-store');
      try {
        return res.render('operations/views/payments.njk', {
          ...(await getPayments(req.query, req.user, db)),
          flashMessages: consumeFlash(req),
        });
      } catch (error) {
        if (!(error instanceof ValidationError)) throw error;
        return res.status(400).render('operations/views/payments.njk', { invalid: true });
      }
    },
  );
  router.post(
    '/admin/payments/:transactionId/external-refund',
    requirePortal('STAFF'),
    requireRole('GARAGE_ADMIN'),
    async (req, res) => {
      res.set('Cache-Control', 'private, no-store');
      let refund;
      try {
        refund = await recordExternalRefund(
          req.params.transactionId,
          { externalReference: req.body?.externalReference },
          req.user,
          { requestId: req.id },
        );
      } catch (error) {
        if (error instanceof ConflictError) {
          return res.status(409).render('operations/views/payments.njk', {
            ...(await getPayments({}, req.user, db)),
            refundConflict: true,
          });
        }
        if (!(error instanceof ValidationError)) throw error;
        return res.status(400).render('operations/views/payments.njk', {
          ...(await getPayments({}, req.user, db)),
          invalidRefund: req.params.transactionId,
        });
      }
      setFlash(
        req,
        'success',
        refund.creditNoteNumber === null
          ? 'External refund recorded.'
          : `External refund recorded. Credit note: ${refund.creditNoteNumber}.`,
      );
      return res.redirect(303, '/admin/payments');
    },
  );
  return router;
}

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
      res.set('Cache-Control', 'private, no-store');
      return res.render('operations/views/day-schedule.njk', {
        flashMessages: consumeFlash(req),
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
