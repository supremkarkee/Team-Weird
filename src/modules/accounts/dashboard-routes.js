// T-100, W-07: the customer's home after signing in (US-BK-07, US-VEH-02). Read only.
// app.js mounts this at /dashboard behind requirePortal('APP') and promptCustomerSignIn, and
// imports this file directly, not through index.js, for the reason given in delete-routes.js.
import { Router } from 'express';

import { requireRole } from '../../shared/auth.js';
import * as bookings from '../bookings/index.js';
import * as vehicles from '../vehicles/index.js';

/** @returns {import('express').Router} */
export function createCustomerDashboardRouter() {
  const router = Router();
  router.use(requireRole('CUSTOMER')); // CONTRIBUTING 7.1: every route declares who may use it

  // SEC1: both reads take the customer from the session, never from the request.
  router.get('/', async (req, res) => {
    const [upcoming, myVehicles] = await Promise.all([
      bookings.listUpcoming(req.user),
      vehicles.listMyVehicles(req.user.id),
    ]);
    res.set('Cache-Control', 'no-store'); // Back must show the current bookings
    return res.render('accounts/views/dashboard.njk', { upcoming, vehicles: myVehicles });
  });

  return router;
}
