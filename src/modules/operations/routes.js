import { Router } from 'express';
import { requireRole } from '../../shared/auth.js';
import { requirePortal } from '../../shared/portal.js';
import { getDashboard } from './service.js';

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
  return router;
}
