/**
 * T-68.4 administrator manual settlement routes.
 *
 * US-BK-15, BR-39, MS-BK-09, F/C-4.1, W-37, #107
 *
 * The application supplies shared session and CSRF protection.
 * The payments module owns the financial transaction.
 */

import { Router } from 'express';

import { requireRole } from '../../shared/auth.js';
import { requirePortal } from '../../shared/portal.js';
import { setFlash } from '../../shared/flash.js';
import { ValidationError } from '../../shared/errors.js';
import { formatPence } from '../../shared/money.js';

import { getSettlementBooking } from './manual-settlement-service.js';

import { getSettlementFinancials } from './manual-settlement-financials.js';

import { createSettlementPresentation } from './manual-settlement-presentation.js';

import { recordManualSettlement } from './manual-settlement-action.js';

const settlementPath = '/admin/bookings/:bookingId/manual-settlement';

/**
 * Prevent storage of private financial information.
 */
function protectSettlementPage(req, res, next) {
  res.set('Cache-Control', 'private, no-store');
  next();
}

/**
 * Load the current booking and outstanding financial record.
 * Recheck eligibility whenever the form is displayed.
 */
async function loadSettlement(bookingId, actor, db) {
  const booking = await getSettlementBooking(bookingId, actor, { db });

  const financials = await getSettlementFinancials(booking.id, actor, { db });

  return createSettlementPresentation(booking, financials);
}

/**
 * Render the original settlement form or validation feedback.
 */
function renderSettlement(res, settlement, { status = 200, values = {}, errors = {} } = {}) {
  const bookingUrl = '/admin/bookings/' + encodeURIComponent(settlement.bookingId);

  return res.status(status).render('operations/views/manual-settlement.njk', {
    settlement,
    bookingUrl,
    settlementUrl: bookingUrl + '/manual-settlement',
    // T-69.4 owns the payment dashboard. Use booking navigation
    // until its administrator route is registered.
    paymentsUrl: null,
    processingAvailable: true,
    values,
    errors,
  });
}

/**
 * Retain only the administrator-entered payment reference.
 * Unexpected payment and identity fields are excluded.
 */
function retainedReference(body) {
  return {
    externalReference:
      typeof body?.externalReference === 'string' ? body.externalReference.slice(0, 100) : '',
  };
}

/**
 * Create the manual settlement router.
 *
 * Mount after the application CSRF middleware.
 *
 * @param {{db?: object}} [options] Optional read dependency.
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
      const settlement = await loadSettlement(req.params.bookingId, req.user, db);

      return renderSettlement(res, settlement);
    },
  );

  router.post(
    settlementPath,
    protectSettlementPage,
    requirePortal('STAFF'),
    requireRole('GARAGE_ADMIN'),
    async (req, res) => {
      const { bookingId } = req.params;

      let result;

      try {
        result = await recordManualSettlement(
          bookingId,
          {
            externalReference: req.body?.externalReference,
          },
          req.user,
          {
            requestId: req.id,
          },
        );
      } catch (error) {
        if (!(error instanceof ValidationError)) {
          throw error;
        }

        const settlement = await loadSettlement(bookingId, req.user, db);

        return renderSettlement(res, settlement, {
          status: 400,
          values: retainedReference(req.body),
          errors: error.fields,
        });
      }

      setFlash(
        req,
        'success',
        `Manual settlement recorded. ${formatPence(result.amountPence)} paid. Balance invoice ${result.invoiceNumber} issued.`,
      );

      return res.redirect(303, '/admin/bookings/' + encodeURIComponent(bookingId));
    },
  );

  return router;
}
