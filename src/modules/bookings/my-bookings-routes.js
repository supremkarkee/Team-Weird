// A customer's own bookings, customer portal only: the list (W-15, US-BK-07, T-54), one
// booking (W-16, US-BK-08, T-55) and cancelling it (W-17, US-BK-04, US-BK-05, T-53).
// app.js mounts this router at /bookings behind requirePortal('APP').
import { Router } from 'express';

import { requireRole } from '../../shared/auth.js';
import { ConflictError, ValidationError } from '../../shared/errors.js';
import { validate } from '../../shared/validate.js';

import { getMyBooking } from './booking-detail.js';
import { listMyBookings, STATUS_LABELS } from './my-bookings.js';
import { dateTime, longDate, validateBookingId } from './route-helpers.js';
import { cancelOwnBooking, getCancellation } from './self-cancel.js';
import { myBookingsSchema } from './validation.js';

// What each invoice or credit note is for, by the transaction it documents (ERD §5).
const DOCUMENT_FOR = {
  DEPOSIT: 'Deposit',
  BALANCE: 'Balance',
  MANUAL_SETTLEMENT: 'Balance, paid to the garage',
  DEPOSIT_REFUND: 'Deposit refund',
  SERVICE_REFUND: 'Refund',
};

const LIST = 'bookings/views/my-bookings.njk';
const DETAIL = 'bookings/views/booking-detail.njk';
const CANCEL = 'bookings/views/cancel.njk';

/**
 * @param {{ paymentDeps?: object }} [deps] paymentDeps ({ gateway, tokenCrypto }) is for tests
 *   only; the app leaves it out
 * @returns {import('express').Router}
 */
export function createMyBookingsRouter({ paymentDeps } = {}) {
  const router = Router();
  router.use(requireRole('CUSTOMER')); // CONTRIBUTING 7.1: every route declares who may use it

  // W-15 My bookings: a GET form, so a filtered list can be bookmarked and Back works.
  router.get('/', async (req, res) => {
    res.set('Cache-Control', 'no-store'); // Back must show the current statuses
    const page = { statuses: STATUS_LABELS, errors: {} };
    let filters;
    try {
      filters = validate(myBookingsSchema, req.query);
    } catch (err) {
      if (!(err instanceof ValidationError)) throw err;
      return res.status(400).render(LIST, { ...page, values: req.query, errors: err.fields });
    }
    const bookings = await listMyBookings(req.user, filters);
    return res.render(LIST, {
      ...page,
      values: filters,
      filtered: Object.values(filters).some((value) => value !== undefined),
      bookings: bookings.map((b) => ({
        ...b,
        dateLabel: longDate.format(new Date(`${b.day}T00:00:00Z`)),
      })),
    });
  });

  // W-16 Booking detail
  router.get('/:id', async (req, res) => {
    const { id } = validateBookingId(req.params);
    const booking = await getMyBooking(req.user, id);
    if (!booking) return res.redirect(`/book/hold/${id}`); // still, or only ever, a checkout: W-13
    res.set('Cache-Control', 'no-store'); // Back must show the current status
    return res.render(DETAIL, {
      booking,
      dateLabel: longDate.format(new Date(`${booking.day}T00:00:00Z`)),
      cancelUntilLabel: booking.cancelUntil && dateTime.format(booking.cancelUntil),
      cancelledLabel: booking.cancelledAt && dateTime.format(booking.cancelledAt),
      completedLabel: booking.serviceRecord && dateTime.format(booking.serviceRecord.completedAt),
      documents: booking.account.documents.map((d) => ({
        ...d,
        purpose: DOCUMENT_FOR[d.transactionType],
        issuedLabel: longDate.format(new Date(d.issuedAt)),
      })),
    });
  });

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
