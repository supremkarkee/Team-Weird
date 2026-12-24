/**
 * T-68.4 administrator manual settlement routes.
 *
 * US-BK-15, BR-39, MS-BK-09, F/C-4.1, W-37, #107
 *
 * Only authenticated garage administrators on the staff
 * portal may access settlement information.
 */

import { Router } from 'express';

import { requireRole } from '../../shared/auth.js';
import { requirePortal } from '../../shared/portal.js';

import { getSettlementBooking } from './manual-settlement-service.js';

import { getSettlementFinancials } from './manual-settlement-financials.js';

import { createSettlementPresentation } from './manual-settlement-presentation.js';

const settlementPath = '/admin/bookings/:bookingId/manual-settlement';

/**
 * Prevent browser and intermediary caching of financial pages.
 */
function protectSettlementPage(req, res, next) {
  res.set('Cache-Control', 'private, no-store');
  next();
}

/**
 * Create the manual settlement confirmation router.
 *
 * Outstanding financial information is retrieved through the
 * public payments interface. Settlement execution remains
 * unavailable until its payment contract is integrated.
 *
 * @param {{db?: object}} [options] Optional database dependency.
 * @returns {import('express').Router}
 */
export function createManualSettlementRouter({ db } = {}) {
  const router = Router();

  router.get(
    settlementPath,
    protectSettlementPage,
    requirePortal('STAFF'),
    requireRole('GARAGE_ADMIN'),
    async (req, res) => {
      const booking = await getSettlementBooking(req.params.bookingId, req.user, { db });

      const financials = await getSettlementFinancials(booking.id, req.user, { db });

      const settlement = createSettlementPresentation(booking, financials);

      const bookingUrl = '/admin/bookings/' + encodeURIComponent(booking.id);

      return res.status(200).render('operations/views/manual-settlement.njk', {
        settlement,
        bookingUrl,
        settlementUrl: bookingUrl + '/manual-settlement',
        paymentsUrl: '/admin/payments',
        processingAvailable: false,
        values: {},
        errors: {},
      });
    },
  );

  return router;
}
