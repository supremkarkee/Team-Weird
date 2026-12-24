import { Router } from 'express';
import { searchBookings } from './booking-search-service.js';
import { bookingDetail } from './booking-detail-service.js';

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
    res.render('operations/views/booking-detail.njk', model);
  });
  return router;
}
