/**
 * T-59.3 / #97
 * W-33 administrator cancellation routes.
 *
 * US-BK-13, BR-26, BR-28.
 */

import { Router } from 'express';

import { requireRole } from '../../shared/auth.js';
import { requirePortal } from '../../shared/portal.js';

import { ValidationError } from '../../shared/errors.js';
import { setFlash } from '../../shared/flash.js';

import { cancelBookingAsAdmin } from './cancellation-action.js';
import { getCancellationBooking } from './cancellation-service.js';

const cancellationPath = '/admin/bookings/:bookingId/cancel';

const dateFormatter = new Intl.DateTimeFormat('en-GB', {
  day: 'numeric',
  month: 'long',
  year: 'numeric',
  timeZone: 'Europe/London',
});

const timeFormatter = new Intl.DateTimeFormat('en-GB', {
  hour: '2-digit',
  minute: '2-digit',
  hourCycle: 'h23',
  timeZone: 'Europe/London',
});

/**
 * Prepare booking information for W-33.
 */
function formatCancellationBooking(booking) {
  const start = new Date(booking.startAt);
  const end = new Date(booking.endAt);

  return {
    id: booking.id,
    day: booking.day,
    serviceName: booking.serviceNameSnapshot,
    appointmentDate: dateFormatter.format(start),
    startTime: timeFormatter.format(start),
    endTime: timeFormatter.format(end),
    durationMinutes: (end.getTime() - start.getTime()) / 60000,
    bayNumber: booking.bayNumber,
    status: booking.status,
    statusLabel: booking.status === 'REASSIGNMENT_REQUIRED' ? 'Reassignment required' : 'Confirmed',
    balanceStatus: booking.balanceStatus,
  };
}

/**
 * Prevent caching of private administrator pages.
 */
function preventCancellationCaching(req, res, next) {
  res.set('Cache-Control', 'private, no-store');
  next();
}

/**
 * Render the cancellation confirmation page.
 */
function renderCancellationPage(res, booking, { values = {}, errors = {}, status = 200 } = {}) {
  return res.status(status).render('operations/views/cancellation.njk', {
    pageTitle: 'Cancel booking',
    booking: formatCancellationBooking(booking),
    values,
    errors,
    scheduleUrl: '/schedule?day=' + encodeURIComponent(booking.day),
    cancellationUrl: '/admin/bookings/' + encodeURIComponent(booking.id) + '/cancel',
  });
}

/**
 * Create the administrator cancellation router.
 *
 * @param {{db?: object, paymentDeps?: object}} [options]
 * @returns {import('express').Router}
 */
export function createCancellationRouter({ db, paymentDeps } = {}) {
  const router = Router();

  router.get(
    cancellationPath,
    requirePortal('STAFF'),
    requireRole('GARAGE_ADMIN'),
    preventCancellationCaching,
    async (req, res) => {
      const booking = await getCancellationBooking(req.params.bookingId, req.user, { db });

      return renderCancellationPage(res, booking);
    },
  );

  router.post(
    cancellationPath,
    requirePortal('STAFF'),
    requireRole('GARAGE_ADMIN'),
    preventCancellationCaching,
    async (req, res) => {
      const booking = await getCancellationBooking(req.params.bookingId, req.user, { db });

      const input = {
        reason: req.body?.reason,
        refundPercent: req.body?.refundPercent,
      };

      try {
        await cancelBookingAsAdmin(booking.id, input, req.user, { paymentDeps });
      } catch (error) {
        if (!(error instanceof ValidationError)) {
          throw error;
        }

        return renderCancellationPage(res, booking, {
          status: 400,
          errors: error.fields,
          values: {
            reason: typeof input.reason === 'string' ? input.reason : '',
            refundPercent: typeof input.refundPercent === 'string' ? input.refundPercent : '',
          },
        });
      }

      setFlash(req, 'success', 'The booking has been cancelled successfully.');

      return res.redirect(303, '/schedule?day=' + encodeURIComponent(booking.day));
    },
  );

  return router;
}
