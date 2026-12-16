import { Router } from 'express';
import { getSettings, listActiveBays, listActiveServices } from './service.js';

export const router = Router();

// US-BK-17, W-36: Garage administrator settings.
// Portal and role guards are applied in app.js before mounting this router.
router.get('/', async (req, res) => {
  const [settings, bays, services] = await Promise.all([
    getSettings(),
    listActiveBays(),
    listActiveServices(),
  ]);

  res.render('garage/views/settings.njk', { settings, bays, services });
});
