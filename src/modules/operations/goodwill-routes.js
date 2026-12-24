/**
 * T-67.4 administrator goodwill refund HTTP routes.
 *
 * US-BK-14, BR-27, MS-BK-09, W-31, W-38, F/C-2.3
 *
 * The application supplies shared CSRF protection before
 * registering this router.
 */

import { Router } from 'express';

import { requireRole } from '../../shared/auth.js';
import { requirePortal } from '../../shared/portal.js';

import { getGoodwillBooking } from './goodwill-service.js';
import { getGoodwillFinancials } from './goodwill-financials.js';
import { goodwillRefundSchema } from './goodwill-validation.js';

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
 * Retain only recognised scalar form fields.
 * Never reflect financial overrides or payment credentials.
 */
function retainedValues(body) {
  return {
    refundPercent: typeof body?.refundPercent === 'string' ? body.refundPercent.slice(0, 20) : '',
    reason: typeof body?.reason === 'string' ? body.reason.slice(0, 500) : '',
  };
}

/**
 * Associate the first validation error with each recognised field.
 */
function validationErrors(error) {
  const errors = {};

  for (const issue of error.issues) {
    const field = issue.path[0];

    if ((field === 'reason' || field === 'refundPercent') && !Object.hasOwn(errors, field)) {
      errors[field] = issue.message;
    }
  }

  return errors;
}

/**
 * Render W-38 using the same restricted booking summary for
 * initial access, validation errors and unavailable payments.
 */
function renderGoodwill(
  res,
  booking,
  { status = 200, values = {}, errors = {}, account = null } = {},
) {
  const financials = createGoodwillFinancialSummary(account);

  // Financial information is available before submission activation.
  // Keep execution disabled until the POST workflow is connected.
  if (financials.available && financials.canRefund) {
    financials.canRefund = false;
    financials.message = 'Refund processing is currently unavailable. Please try again later.';
  }
  const bookingUrl = '/admin/bookings/' + encodeURIComponent(booking.id);

  return res.status(status).render('operations/views/goodwill-refund.njk', {
    booking: createGoodwillBookingSummary(booking),
    financials,
    bookingUrl,
    goodwillUrl: bookingUrl + '/goodwill-refund',
    values,
    errors,
  });
}

/**
 * Create the administrator goodwill refund router.
 *
 * Refund processing remains unavailable until the trusted
 * payments contract can establish and enforce refundable funds.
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
      // Recheck current booking eligibility on every submission.
      const booking = await getGoodwillBooking(req.params.bookingId, req.user, { db });

      const input = {
        refundPercent: req.body?.refundPercent,
        reason: req.body?.reason,
      };

      const result = goodwillRefundSchema.safeParse(input);

      if (!result.success) {
        return renderGoodwill(res, booking, {
          status: 400,
          values: retainedValues(input),
          errors: validationErrors(result.error),
        });
      }

      // Never manufacture financial information or report a refund
      // as successful without an authoritative payment result.
      return renderGoodwill(res, booking, {
        status: 503,
        values: {
          refundPercent: String(result.data.refundPercent),
          reason: result.data.reason,
        },
      });
    },
  );

  return router;
}
