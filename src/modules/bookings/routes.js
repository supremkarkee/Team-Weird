// T-25, US-BK-01: booking steps 1 and 2 (W-11, W-12), customer portal only.
// T-39, US-BK-02: the checkout hold (W-13).
// app.js mounts this router at /book behind requirePortal('APP'); paths below are
// relative ('/' is /book). Steps 1 and 2 are GET: choosing changes nothing (CONTRIBUTING).
// Starting and leaving checkout change state, so they are POST.
import { Router } from 'express';

import { requireRole } from '../../shared/auth.js';
import { ConflictError, ForbiddenError, ValidationError } from '../../shared/errors.js';
import { consumeFlash, setFlash } from '../../shared/flash.js';
import { createRateLimiters } from '../../shared/rateLimit.js';
import { validate } from '../../shared/validate.js';
import * as garage from '../garage/index.js';
import * as vehicles from '../vehicles/index.js';

import { SlotTakenError } from './allocation.js';
import { calendar } from './availability.js';
import {
  abandonHold,
  CheckoutRefusedError,
  completeDeposit,
  getAvailability,
  getHold,
  HoldLapsedError,
  payDeposit,
  startCheckout,
} from './service.js';
import {
  dateStepSchema,
  holdIdSchema,
  holdSchema,
  paymentReturnSchema,
  paySchema,
  serviceStepSchema,
} from './validation.js';

const SERVICE_STEP = 'bookings/views/service-step.njk';
const DATE_STEP = 'bookings/views/date-step.njk';
const HOLD_STEP = 'bookings/views/hold.njk';
const CONFIRMED = 'bookings/views/confirmed.njk';

// US-BK-02: why checkout did not start, shown on W-12 (W-13 refused states).
const REFUSED = {
  open_hold:
    'You already have a checkout in progress. Finish or cancel it before starting another.',
  booking_cap: 'You already have the most active bookings allowed at once.',
  vehicle_clash: 'This vehicle already has a booking at that time.',
};
const SLOT_TAKEN = 'Sorry, that slot was just taken. Choose another time.';
const GATEWAY_DOWN =
  'We could not reach the payment provider, and nothing was charged. Please try again.';

const longDate = new Intl.DateTimeFormat('en-GB', {
  weekday: 'long',
  day: 'numeric',
  month: 'long',
  year: 'numeric',
  timeZone: 'UTC', // already a garage-local calendar date
});
// W-14: the free-cancellation deadline, in UK time (CFG-01).
const dateTime = new Intl.DateTimeFormat('en-GB', {
  weekday: 'long',
  day: 'numeric',
  month: 'long',
  hour: '2-digit',
  minute: '2-digit',
  timeZone: 'Europe/London',
});

/**
 * @param {{ securityLog: { record: Function }, paymentDeps?: object }} deps paymentDeps
 *   ({ gateway, tokenCrypto }) is for tests only; the app leaves it out
 * @returns {import('express').Router}
 */
export function createBookingRouter({ securityLog, paymentDeps }) {
  const router = Router();
  router.use(requireRole('CUSTOMER')); // CONTRIBUTING 7.1: every route declares who may use it

  // AD-10: availability is limited to 60 requests per minute per signed-in user,
  // and starting checkout to 10 per hour per customer.
  // T-41: paying is limited to 5 attempts per 10 minutes per customer (AD-10).
  const { availabilityPerUser, checkoutStartPerCustomer, failedPaymentPerCustomer } =
    createRateLimiters({ securityLog });

  /** The customer's own, non-archived vehicles (US-VEH-02 AC1), and the chosen one. */
  async function ownVehicle(req, vehicleId) {
    const mine = await vehicles.listMyVehicles(req.user.id);
    if (vehicleId === undefined) return { mine, vehicle: undefined };
    const vehicle = mine.find((v) => v.id === vehicleId);
    // Someone else's or an archived vehicle gets the same 403 (US-VEH-02 AC3).
    if (!vehicle) throw new ForbiddenError('not_owner');
    return { mine, vehicle };
  }

  // W-11 Book, step 1: vehicle and service
  router.get('/', async (req, res) => {
    let chosen;
    try {
      chosen = validate(serviceStepSchema, req.query);
    } catch (err) {
      if (!(err instanceof ValidationError)) throw err;
      chosen = {}; // a broken link just starts the steps afresh
    }
    const [{ mine }, services] = await Promise.all([
      ownVehicle(req, undefined),
      garage.listActiveServices(),
    ]);
    res.render(SERVICE_STEP, {
      vehicles: mine,
      services,
      chosen: {
        vehicleId: mine.some((v) => v.id === chosen.vehicleId) ? chosen.vehicleId : undefined,
        serviceId: services.some((s) => s.id === chosen.serviceId) ? chosen.serviceId : undefined,
      },
    });
  });

  // W-12 Book, step 2: date and time
  router.get('/date', availabilityPerUser, async (req, res) => {
    let input;
    try {
      input = validate(dateStepSchema, req.query);
    } catch (err) {
      if (!(err instanceof ValidationError)) throw err;
      return renderStepOneAgain(req, res, err.fields);
    }

    return renderDateStep(req, res, input);
  });

  /** Step 1 again with a 400 and the reason, when the choice so far is not usable. */
  async function renderStepOneAgain(req, res, errors) {
    const [{ mine }, services] = await Promise.all([
      ownVehicle(req, undefined),
      garage.listActiveServices(),
    ]);
    return res.status(400).render(SERVICE_STEP, { vehicles: mine, services, chosen: {}, errors });
  }

  /**
   * W-12 for a vehicle, service and optional date. `notice` explains why the customer is
   * back here (a refused or lost checkout); the times are always read afresh (AC2).
   */
  async function renderDateStep(req, res, input, { status = 200, notice } = {}) {
    const { vehicle } = await ownVehicle(req, input.vehicleId);
    const services = await garage.listActiveServices();
    const service = services.find((s) => s.id === input.serviceId);
    // getAvailability throws NotFoundError (404) for an unknown or switched-off service.
    const days = calendar(await getAvailability(input.serviceId));

    const chosenDay = days.find((d) => d.day === input.day);
    res.status(status).render(DATE_STEP, {
      vehicle,
      service,
      days,
      chosenDay: chosenDay?.available ? chosenDay : undefined,
      dayNotAvailable: input.day !== undefined && !chosenDay?.available && !notice,
      notice,
      messages: consumeFlash(req),
      // Going back keeps the vehicle and service but never a date (US-BK-01 AC2).
      changeLink: `/book?vehicleId=${vehicle.id}&serviceId=${service.id}`,
    });
  }

  // US-BK-02 AC1: start checkout. The hold page is a GET, so a reload never books twice.
  router.post('/hold', checkoutStartPerCustomer, async (req, res) => {
    let input;
    try {
      input = validate(holdSchema, req.body);
    } catch (err) {
      if (!(err instanceof ValidationError)) throw err;
      return renderStepOneAgain(req, res, err.fields);
    }

    try {
      const hold = await startCheckout(req.user, input, { requestId: req.id });
      return res.redirect(303, `/book/hold/${hold.id}`);
    } catch (err) {
      if (err instanceof SlotTakenError) {
        return renderDateStep(req, res, input, { status: 409, notice: SLOT_TAKEN });
      }
      if (err instanceof CheckoutRefusedError) {
        return renderDateStep(req, res, input, { status: 409, notice: REFUSED[err.reason] });
      }
      if (err instanceof ValidationError && err.fields.time) {
        return renderDateStep(req, res, input, { status: 400, notice: err.fields.time });
      }
      if (err instanceof ValidationError) return renderStepOneAgain(req, res, err.fields);
      throw err; // 403 and anything unexpected go to the shared error handler
    }
  });

  // W-13 Checkout, or W-14 once confirmed. Every state is read from the database, so a
  // reload or the browser's Back button shows where the booking really is.
  router.get('/hold/:id', async (req, res) => {
    const { id } = validateHoldId(req.params);
    res.set('Cache-Control', 'no-store'); // Back must never show a stale countdown
    return renderHold(req, res, id);
  });

  async function renderHold(req, res, id, { status = 200, errors, values, notice } = {}) {
    const hold = await getHold(req.user, id);
    const page = {
      hold,
      dateLabel: longDate.format(new Date(`${hold.day}T00:00:00Z`)),
      messages: consumeFlash(req),
    };
    if (hold.view === 'confirmed') {
      return res.status(status).render(CONFIRMED, {
        ...page,
        cancelUntilLabel: dateTime.format(hold.cancelUntil),
      });
    }
    return res.status(status).render(HOLD_STEP, {
      ...page,
      timer: formatTimer(hold.timerSeconds),
      values: values ?? { billingAddress: hold.billingAddress },
      errors,
      notice,
    });
  }

  // US-BK-03, F/C-1 steps 1 and 2: Pay deposit. The browser goes to the gateway's card page.
  router.post('/hold/:id/pay', failedPaymentPerCustomer, async (req, res) => {
    const { id } = validateHoldId(req.params);
    let input;
    try {
      input = validate(paySchema, req.body); // BR-13: no amount is accepted
    } catch (err) {
      if (!(err instanceof ValidationError)) throw err;
      return renderHold(req, res, id, { status: 400, errors: err.fields, values: req.body });
    }
    try {
      const { url } = await payDeposit(req.user, id, input, { requestId: req.id, paymentDeps });
      return res.redirect(303, url);
    } catch (err) {
      if (err instanceof HoldLapsedError || err instanceof ConflictError) {
        return res.redirect(303, `/book/hold/${id}`); // the page shows where it stands
      }
      if (err?.name === 'GatewayError') {
        // Nothing was charged; pressing Pay again reuses the same deposit and card page.
        return renderHold(req, res, id, { status: 503, values: input, notice: GATEWAY_DOWN });
      }
      throw err;
    }
  });

  // F/C-1 step 3: back from the card page (EC-37: a GET, checked with the gateway first).
  router.get('/hold/:id/return', async (req, res) => {
    const { id } = validateHoldId(req.params);
    let query;
    try {
      query = validate(paymentReturnSchema, req.query);
    } catch (err) {
      if (err instanceof ValidationError) throw new ForbiddenError('bad_payment_return');
      throw err;
    }
    await completeDeposit(req.user, id, query, { requestId: req.id, paymentDeps });
    return res.redirect(303, `/book/hold/${id}`); // Post/Redirect/Get: a reload changes nothing
  });

  // US-BK-02 AC3, BR-21: Cancel or Back releases the slot at once.
  router.post('/hold/:id/cancel', async (req, res) => {
    const { id } = validateHoldId(req.params);
    const back = await abandonHold(req.user, id, { requestId: req.id });
    setFlash(req, 'success', 'Your slot has been released.');
    res.redirect(
      303,
      `/book/date?vehicleId=${back.vehicleId}&serviceId=${back.serviceId}&day=${back.day}`,
    );
  });

  return router;
}

/** A malformed hold ID gets the same 403 as someone else's (US-VEH-02 AC3 pattern). */
function validateHoldId(params) {
  try {
    return validate(holdIdSchema, params);
  } catch (err) {
    if (err instanceof ValidationError) throw new ForbiddenError('not_owner');
    throw err;
  }
}

/** CFG-10: seconds as m:ss, e.g. 300 → '5:00'. */
function formatTimer(seconds) {
  return `${Math.floor(seconds / 60)}:${String(seconds % 60).padStart(2, '0')}`;
}
