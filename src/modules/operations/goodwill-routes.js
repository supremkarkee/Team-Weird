/**
 * T-67.4 administrator goodwill refund HTTP routes.
 *
 * US-BK-14, BR-27, MS-BK-09, W-31, W-38, F/C-2.3
 *
 * The staff portal and garage administrator guards apply
 * before booking or financial information is accessed.
 */

import { Router } from 'express';

import { requireRole } from '../../shared/auth.js';
import { requirePortal } from '../../shared/portal.js';

import { getGoodwillBooking } from './goodwill-service.js';

import {
  createGoodwillBookingSummary,
  createGoodwillFinancialSummary,
} from './goodwill-presentation.js';

const goodwillPath = '/admin/bookings/:bookingId/goodwill-refund';

/**
 * Prevent storage of private administrator booking information.
 */
function protectGoodwillPage(req, res, next) {
  res.set('Cache-Control', 'private, no-store');
  next();
}

/**
 * Create the W-38 administrator goodwill refund router.
 *
 * Financial information remains unavailable until the trusted
 * staff payment interface is connected.
 *
 * @param {{db?: object}} [options] Optional database dependency.
 * @returns {import('express').Router}
 */
export function createGoodwillRouter({ db } = {}) {
  const router = Router();

  router.get(
    goodwillPath,
    protectGoodwillPage,
    requirePortal('STAFF'),
    requireRole('GARAGE_ADMIN'),
    async (req, res) => {
      const booking = await getGoodwillBooking(req.params.bookingId, req.user, { db });

      const bookingUrl = '/admin/bookings/' + encodeURIComponent(booking.id);

      return res.status(200).render('operations/views/goodwill-refund.njk', {
        booking: createGoodwillBookingSummary(booking),
        financials: createGoodwillFinancialSummary(null),
        bookingUrl,
        goodwillUrl: bookingUrl + '/goodwill-refund',
        values: {},
        errors: {},
      });
    },
  );

  return router;
}
