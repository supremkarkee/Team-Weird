import { Router } from 'express';

export const router = Router();

// US-BK-17, W-36: Garage administrator settings.
// Portal and role guards are applied in app.js before mounting this router.
router.get('/', (req, res) => {
  res.render('garage/views/settings.njk');
});
