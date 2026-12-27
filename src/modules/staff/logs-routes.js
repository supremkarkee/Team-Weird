// T-71.4: W-41 Logs (US-STF-05). app.js mounts this at /logs on the staff portal behind
// requireRole('TECH_ADMIN'). GET only: there is no POST, PUT, PATCH or DELETE route here,
// so no log entry can be changed or removed through the app (US-STF-05 AC2, ERD §7).
import { Router } from 'express';
import { viewLogs } from './logs-service.js';

const VIEW = 'staff/views/logs.njk';

export function createLogsRouter({ db } = {}) {
  const router = Router();
  router.get('/', async (req, res) => {
    res.set('Cache-Control', 'private, no-store'); // logs name accounts and IP addresses
    const model = await viewLogs(req.query, req.user, { db });
    res.status(model.errors ? 400 : 200).render(VIEW, model);
  });
  return router;
}
