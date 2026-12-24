import { Router } from 'express';
import { searchBookings } from './booking-search-service.js';
import { bookingDetail, markAbsent } from './booking-detail-service.js';
import { consumeFlash, setFlash } from '../../shared/flash.js';
import { ConflictError } from '../../shared/errors.js';

/** W-30: mounted behind the staff portal and GARAGE_ADMIN guards in app.js. */
export function createBookingSearchRouter({ db }) {
  const router = Router();
  router.get('/', async (req, res) => {
    res.set('Cache-Control', 'private, no-store');
    const model = await searchBookings(req.query, req.user, db);
    res.status(model.errors ? 400 : 200).render('operations/views/booking-search.njk', model);
  });
  router.get('/:bookingId', async (req, res) => {
    res.set('Cache-Control', 'private, no-store');
    const model = await bookingDetail(req.params.bookingId, req.user, db);
    res.render('operations/views/booking-detail.njk', { ...model, messages: consumeFlash(req) });
  });
  router.post('/:bookingId/no-show', async (req, res) => {
    const { bookingId } = req.params;
    res.set('Cache-Control', 'private, no-store');
    try {
      await markAbsent(bookingId, req.user);
    } catch (error) {
      if (!(error instanceof ConflictError)) throw error;
      const model = await bookingDetail(bookingId, req.user, db);
      const warning =
        error.message === 'too_early'
          ? 'The no-show grace period has not ended.'
          : 'This booking can no longer be marked as a no-show.';
      return res.status(409).render('operations/views/booking-detail.njk', { ...model, warning });
    }
    setFlash(req, 'success', 'No-show recorded. The deposit was kept and no balance was charged.');
    return res.redirect(303, '/admin/bookings/' + encodeURIComponent(bookingId));
  });
  return router;
}
