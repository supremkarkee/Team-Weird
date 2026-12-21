// T-25, US-BK-01: booking steps 1 and 2 (W-11, W-12), customer portal only.
// T-39, US-BK-02: the checkout hold (W-13).
// app.js mounts this router at /book behind requirePortal('APP'); paths below are
// relative ('/' is /book). Steps 1 and 2 are GET: choosing changes nothing (CONTRIBUTING).
// Starting and leaving checkout change state, so they are POST.
import { Router } from 'express';

import { requireRole } from '../../shared/auth.js';
import { ForbiddenError, ValidationError } from '../../shared/errors.js';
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
  getAvailability,
  getHold,
  startCheckout,
} from './service.js';
import { dateStepSchema, holdIdSchema, holdSchema, serviceStepSchema } from './validation.js';

const SERVICE_STEP = 'bookings/views/service-step.njk';
const DATE_STEP = 'bookings/views/date-step.njk';
const HOLD_STEP = 'bookings/views/hold.njk';

// US-BK-02: why checkout did not start, shown on W-12 (W-13 refused states).
const REFUSED = {
  open_hold:
    'You already have a checkout in progress. Finish or cancel it before starting another.',
  booking_cap: 'You already have the most active bookings allowed at once.',
  vehicle_clash: 'This vehicle already has a booking at that time.',
};
const SLOT_TAKEN = 'Sorry, that slot was just taken. Choose another time.';

const longDate = new Intl.DateTimeFormat('en-GB', {
  weekday: 'long',
  day: 'numeric',
  month: 'long',
  year: 'numeric',
  timeZone: 'UTC', // already a garage-local calendar date
});

/**
 * @param {{ securityLog: { record: Function } }} deps
 * @returns {import('express').Router}
 */
export function createBookingRouter({ securityLog }) {
  const router = Router();
  router.use(requireRole('CUSTOMER')); // CONTRIBUTING 7.1: every route declares who may use it

  // AD-10: availability is limited to 60 requests per minute per signed-in user,
  // and starting checkout to 10 per hour per customer.
  const { availabilityPerUser, checkoutStartPerCustomer } = createRateLimiters({ securityLog });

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

  // W-13 Checkout (the hold part; T-41 adds the billing address, card and Pay).
  router.get('/hold/:id', async (req, res) => {
    const { id } = validateHoldId(req.params);
    const hold = await getHold(req.user, id);
    res.set('Cache-Control', 'no-store'); // Back must never show a stale countdown
    res.render(HOLD_STEP, {
      hold,
      dateLabel: longDate.format(new Date(`${hold.day}T00:00:00Z`)),
      timer: formatTimer(hold.timerSeconds),
    });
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
