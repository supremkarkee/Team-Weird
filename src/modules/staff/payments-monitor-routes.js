// T-72.4: W-42 Payments monitor (US-STF-06). app.js mounts this at /payments-monitor on the
// staff portal behind requireRole('TECH_ADMIN'). GET only: there is no route that refunds,
// settles or changes anything (US-STF-06 AC3, AD-06).
import { Router } from 'express';
import { viewPaymentsMonitor } from './payments-monitor-service.js';

const VIEW = 'staff/views/payments-monitor.njk';

/** @param {{ db?: object, paymentDeps?: object }} [deps] paymentDeps: tests only */
export function createPaymentsMonitorRouter({ db, paymentDeps } = {}) {
  const router = Router();
  router.get('/', async (req, res) => {
    res.set('Cache-Control', 'private, no-store');
    const model = await viewPaymentsMonitor(req.query, req.user, { db, paymentDeps });
    res.status(model.errors ? 400 : 200).render(VIEW, model);
  });
  return router;
}
