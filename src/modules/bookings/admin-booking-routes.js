import { Router } from 'express';
import { ConflictError, ForbiddenError, ValidationError } from '../../shared/errors.js';
import { createRateLimiters } from '../../shared/rateLimit.js';
import { validate } from '../../shared/validate.js';
import * as garage from '../garage/index.js';
import { validateBookingId } from './route-helpers.js';
import { adminHoldSchema, paymentReturnSchema, serviceStepSchema } from './validation.js';
import {
  getAvailability,
  startCheckout,
  getHold,
  payDeposit,
  completeDeposit,
  abandonHold,
} from './service.js';

const root = '/admin/book';
const page = 'bookings/views/admin-book.njk';
function returnFields(req) {
  const parsed = paymentReturnSchema.safeParse(req.query);
  if (!parsed.success) throw new ForbiddenError('bad_payment_return');
  return parsed.data;
}
// No session, database access, gateway lookup or automatic redirect on this hop.
export function continueCheckout(req, res) {
  const { id } = validateBookingId(req.params);
  res.set({ 'Cache-Control': 'no-store', 'Referrer-Policy': 'no-referrer' });
  return res.render('bookings/views/admin-continue.njk', { id, fields: returnFields(req) });
}

export function createAdminBookingRouter({ securityLog, paymentDeps }) {
  const router = Router();
  const limits = createRateLimiters({ securityLog });
  router.use((req, res, next) => {
    res.set('Cache-Control', 'private, no-store');
    next();
  });
  router.get('/', async (req, res) =>
    res.render(page, { services: await garage.listActiveServices() }),
  );

  async function choices(res, serviceId, status = 200, notice, values = {}) {
    const service = (await garage.listActiveServices()).find((s) => s.id === serviceId);
    if (!service) throw new ValidationError({ serviceId: 'Choose an available service' });
    const availability = await getAvailability(serviceId);
    const days = availability.days.filter((item) => item.times.length > 0);
    return res.status(status).render(page, { service, days, notice, values });
  }
  router.get('/date', limits.availabilityPerUser, async (req, res) => {
    const { serviceId } = validate(serviceStepSchema, req.query);
    return choices(res, serviceId);
  });
  router.post('/hold', limits.checkoutStartPerCustomer, async (req, res) => {
    const { serviceId } = validate(serviceStepSchema, req.body ?? {});
    const { slot, adminNote } = req.body ?? {};
    const [day, time] =
      typeof slot === 'string' && /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}$/.test(slot)
        ? slot.split('T')
        : [undefined, undefined];
    const values = { slot, adminNote: typeof adminNote === 'string' ? adminNote : '' };
    try {
      const input = validate(adminHoldSchema, { day, time, serviceId, adminNote });
      const { id } = await startCheckout(req.user, input, { requestId: req.id });
      return res.redirect(303, root + '/hold/' + id);
    } catch (err) {
      if (err instanceof ValidationError)
        return choices(
          res,
          serviceId,
          400,
          err.fields.adminNote || 'Choose an available slot.',
          values,
        );
      if (err instanceof ConflictError)
        return choices(
          res,
          serviceId,
          409,
          err.reason === 'open_hold'
            ? 'Finish or cancel your open checkout first.'
            : 'That slot is no longer available.',
          values,
        );
      throw err;
    }
  });
  router.get('/hold/:id', async (req, res) => {
    const { id } = validateBookingId(req.params);
    const hold = await getHold(req.user, id);
    if (hold.view === 'confirmed') return res.redirect(303, '/admin/bookings/' + id);
    return res.render(page, { hold });
  });
  router.post('/hold/:id/cancel', async (req, res) => {
    const { id } = validateBookingId(req.params);
    const back = await abandonHold(req.user, id, { requestId: req.id });
    return res.redirect(303, root + '/date?serviceId=' + back.serviceId);
  });
  router.post('/hold/:id/pay', limits.failedPaymentPerCustomer, async (req, res) => {
    const { id } = validateBookingId(req.params);
    try {
      const { url } = await payDeposit(req.user, id, {}, { paymentDeps, requestId: req.id });
      return res.redirect(303, url);
    } catch (err) {
      if (err instanceof ConflictError) return res.redirect(303, root + '/hold/' + id);
      if (err.name === 'GatewayError')
        return res.status(503).render(page, {
          hold: await getHold(req.user, id),
          notice: 'The card page is unavailable. Check payment status before trying again.',
        });
      throw err;
    }
  });
  router.get('/hold/:id/return', async (req, res) => {
    const { id } = validateBookingId(req.params);
    await completeDeposit(req.user, id, returnFields(req), { paymentDeps, requestId: req.id });
    return res.redirect(303, root + '/hold/' + id);
  });
  return router;
}
