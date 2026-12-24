/**
 * T-67.4 administrator goodwill refund HTTP routes.
 *
 * US-BK-14, BR-17, BR-27, BR-28, MS-BK-09,
 * W-31, W-38, F/C-2.3.
 *
 * Shared CSRF protection is registered by the application.
 * T-64 owns financial execution and transaction boundaries.
 */

import { Router } from 'express';

import { requireRole } from '../../shared/auth.js';
import { requirePortal } from '../../shared/portal.js';
import { ValidationError } from '../../shared/errors.js';
import { setFlash } from '../../shared/flash.js';
import { formatPence } from '../../shared/money.js';

import { getGoodwillBooking } from './goodwill-service.js';
import { getGoodwillFinancials } from './goodwill-financials.js';
import { recordGoodwillRefund } from './goodwill-action.js';

import {
  createGoodwillBookingSummary,
  createGoodwillFinancialSummary,
} from './goodwill-presentation.js';

const goodwillPath = '/admin/bookings/:bookingId/goodwill-refund';

/**
 * Prevent caching of private administrator financial information.
 */
function protectGoodwillPage(req, res, next) {
  res.set('Cache-Control', 'private, no-store');
  next();
}

/**
 * Retain only recognised administrator-entered scalar fields.
 * Never trust submitted payment amounts or actor information.
 */
function retainedValues(body) {
  return {
    refundPercent: typeof body?.refundPercent === 'string' ? body.refundPercent.slice(0, 20) : '',
    reason: typeof body?.reason === 'string' ? body.reason.slice(0, 500) : '',
  };
}

/**
 * Render W-38 using restricted booking and payment information.
 */
function renderGoodwill(
  res,
  booking,
  { status = 200, values = {}, errors = {}, account = null, snapshotError = null } = {},
) {
  const financials = createGoodwillFinancialSummary(account);

  const bookingUrl = '/admin/bookings/' + encodeURIComponent(booking.id);

  return res.status(status).render('operations/views/goodwill-refund.njk', {
    booking: createGoodwillBookingSummary(booking),
    financials,
    bookingUrl,
    goodwillUrl: bookingUrl + '/goodwill-refund',
    values,
    errors,
    snapshotError,
  });
}

/**
 * Create the protected W-38 administrator refund router.
 *
 * @param {{db?: object, paymentDeps?: object}} [options]
 * Trusted application dependencies.
 * @returns {import('express').Router}
 */
export function createGoodwillRouter({ db, paymentDeps } = {}) {
  const router = Router();

  router.get(
    goodwillPath,
    protectGoodwillPage,
    requirePortal('STAFF'),
    requireRole('GARAGE_ADMIN'),
    async (req, res) => {
      const booking = await getGoodwillBooking(req.params.bookingId, req.user, { db });

      const account = await getGoodwillFinancials(req.params.bookingId, req.user, { db });

      return renderGoodwill(res, booking, { account });
    },
  );

  router.post(
    goodwillPath,
    protectGoodwillPage,
    requirePortal('STAFF'),
    requireRole('GARAGE_ADMIN'),
    async (req, res) => {
      const { bookingId } = req.params;

      // Recheck booking eligibility before processing form data.
      const booking = await getGoodwillBooking(bookingId, req.user, { db });

      const input = {
        refundPercent: req.body?.refundPercent,
        reason: req.body?.reason,
        expectedRefundablePence: req.body?.expectedRefundablePence,
      };

      let result;

      try {
        // T-64 performs the final financial comparison under
        // its own booking lock and owns gateway communication.
        result = await recordGoodwillRefund(bookingId, input, req.user, {
          requestId: req.id,
          deps: paymentDeps,
        });
      } catch (error) {
        if (!(error instanceof ValidationError)) {
          throw error;
        }

        // Refresh the account after validation failures.
        // Do not display submitted financial amounts.
        const account = await getGoodwillFinancials(bookingId, req.user, { db });

        const errors = {};

        for (const field of ['refundPercent', 'reason']) {
          if (error.fields?.[field]) {
            errors[field] = error.fields[field];
          }
        }

        const snapshotError = error.fields?.expectedRefundablePence
          ? 'Refund information is invalid. Review the current balance and try again.'
          : null;

        return renderGoodwill(res, booking, {
          status: 400,
          values: retainedValues(input),
          errors,
          account,
          snapshotError,
        });
      }

      // Never automatically retry a pending financial operation.
      if (result.outcome === 'PENDING') {
        setFlash(
          req,
          'warning',
          'Refund pending. Do not submit the same refund again. The outstanding refund will be reviewed.',
        );
      } else if (result.outcome === 'REFUNDED') {
        setFlash(
          req,
          'success',
          `Goodwill refund completed. ${formatPence(result.amountPence)} refunded to the original payment card.`,
        );
      } else {
        // An unexpected result must never be represented as success.
        setFlash(
          req,
          'warning',
          'Refund status could not be confirmed. Do not submit the refund again. Review the payment records.',
        );
      }

      // Post/Redirect/Get prevents form resubmission on refresh.
      return res.redirect(303, '/admin/bookings/' + encodeURIComponent(bookingId));
    },
  );

  return router;
}
