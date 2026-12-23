// T-53, US-BK-04, US-BK-05: a customer's own bookings, customer portal only. For now only
// W-17 (cancel); My bookings (W-15, T-54) and the booking's detail (W-16, T-55) join it.
// app.js mounts this router at /bookings behind requirePortal('APP').
import { Router } from 'express';

import { requireRole } from '../../shared/auth.js';
import { ConflictError } from '../../shared/errors.js';

import { dateTime, longDate, validateBookingId } from './route-helpers.js';
import { cancelOwnBooking, getCancellation } from './self-cancel.js';

const CANCEL = 'bookings/views/cancel.njk';

/**
 * @param {{ paymentDeps?: object }} [deps] paymentDeps ({ gateway, tokenCrypto }) is for tests
 *   only; the app leaves it out
 * @returns {import('express').Router}
 */
export function createMyBookingsRouter({ paymentDeps } = {}) {
  const router = Router();
  router.use(requireRole('CUSTOMER')); // CONTRIBUTING 7.1: every route declares who may use it

  // W-17: every state is read from the database, so a reload shows where the refund is.
  router.get('/:id/cancel', async (req, res) => {
    const { id } = validateBookingId(req.params);
    return renderCancel(req, res, id);
  });

  // US-BK-04 AC1, F/C-2.1. Nothing in the form is read: no amount, no owner, no reason.
  router.post('/:id/cancel', async (req, res) => {
    const { id } = validateBookingId(req.params);
    try {
      await cancelOwnBooking(req.user, id, { requestId: req.id, paymentDeps });
    } catch (err) {
      // The window closed, or it is already cancelled: the page says which.
      if (err instanceof ConflictError) return renderCancel(req, res, id, 409);
      throw err;
    }
    return res.redirect(303, `/bookings/${id}/cancel`);
  });

  async function renderCancel(req, res, id, status = 200) {
    const booking = await getCancellation(req.user, id);
    res.set('Cache-Control', 'no-store'); // Back must never offer a cancel that has passed
    return res.status(status).render(CANCEL, {
      booking,
      dateLabel: longDate.format(new Date(`${booking.day}T00:00:00Z`)),
      cancelUntilLabel: booking.cancelUntil && dateTime.format(booking.cancelUntil),
    });
  }

  return router;
}
