// T-25, US-BK-01: booking steps 1 and 2 (W-11, W-12), customer portal only.
// app.js mounts this router at /book behind requirePortal('APP'); paths below are
// relative ('/' is /book). Both steps are GET: choosing changes nothing (CONTRIBUTING).
import { Router } from 'express';

import { requireRole } from '../../shared/auth.js';
import { ForbiddenError, ValidationError } from '../../shared/errors.js';
import { createRateLimiters } from '../../shared/rateLimit.js';
import { validate } from '../../shared/validate.js';
import * as garage from '../garage/index.js';
import * as vehicles from '../vehicles/index.js';

import { calendar } from './availability.js';
import { getAvailability } from './service.js';
import { dateStepSchema, serviceStepSchema } from './validation.js';

const SERVICE_STEP = 'bookings/views/service-step.njk';
const DATE_STEP = 'bookings/views/date-step.njk';

/**
 * @param {{ securityLog: { record: Function } }} deps
 * @returns {import('express').Router}
 */
export function createBookingRouter({ securityLog }) {
  const router = Router();
  router.use(requireRole('CUSTOMER')); // CONTRIBUTING 7.1: every route declares who may use it

  // AD-10: availability is limited to 60 requests per minute per signed-in user.
  const { availabilityPerUser } = createRateLimiters({ securityLog });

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
      // Step 1 again, with what was chosen so far and the reason.
      const [{ mine }, services] = await Promise.all([
        ownVehicle(req, undefined),
        garage.listActiveServices(),
      ]);
      return res.status(400).render(SERVICE_STEP, {
        vehicles: mine,
        services,
        chosen: {},
        errors: err.fields,
      });
    }

    const { vehicle } = await ownVehicle(req, input.vehicleId);
    const services = await garage.listActiveServices();
    const service = services.find((s) => s.id === input.serviceId);
    // getAvailability throws NotFoundError (404) for an unknown or switched-off service.
    const days = calendar(await getAvailability(input.serviceId));

    const chosenDay = days.find((d) => d.day === input.day);
    res.render(DATE_STEP, {
      vehicle,
      service,
      days,
      chosenDay: chosenDay?.available ? chosenDay : undefined,
      dayNotAvailable: input.day !== undefined && !chosenDay?.available,
      // Going back keeps the vehicle and service but never a date (US-BK-01 AC2).
      changeLink: `/book?vehicleId=${vehicle.id}&serviceId=${service.id}`,
    });
  });

  return router;
}