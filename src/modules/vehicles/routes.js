// Thin: who may call it, validate, call the service, redirect (Post/Redirect/Get).
// app.js mounts this router at /vehicles behind requirePortal('APP'), so the paths
// below are relative ('/' is /vehicles). The app-wide CSRF check in app.js runs for
// every POST before it reaches this router (there is no shared/csrf.js yet).
import { Router } from 'express';
import { requireRole } from '../../shared/auth.js';
import { validate } from '../../shared/validate.js';
import { ConflictError, ForbiddenError, ValidationError } from '../../shared/errors.js';
import { FUEL_TYPES, TRANSMISSIONS, isVehicleId, vehicleSchema } from './validation.js';
import * as service from './service.js';

const LIST = 'vehicles/views/list.njk';
const FORM = 'vehicles/views/form.njk';

export const router = Router();
router.use(requireRole('CUSTOMER')); // CONTRIBUTING 7.1: every route declares who may use it

/** A badly shaped :id gets the same 403 as someone else's vehicle (US-VEH-02 AC3). */
function vehicleIdFrom(req) {
  if (!isVehicleId(req.params.id)) throw new ForbiddenError('not_owner');
  return req.params.id;
}

function renderForm(res, status, { vehicle, values, errors }) {
  return res.status(status).render(FORM, {
    vehicle,
    values,
    errors,
    fuelTypes: FUEL_TYPES,
    transmissions: ['', ...TRANSMISSIONS],
  });
}

// W-08 My vehicles (US-VEH-02)
router.get('/', async (req, res) => {
  const vehicles = await service.listMyVehicles(req.user.id);
  res.render(LIST, { vehicles });
});

// W-09 empty form (US-VEH-01)
router.get('/new', (req, res) => renderForm(res, 200, { values: {}, errors: {} }));

// Create (US-VEH-01)
router.post('/', async (req, res) => {
  try {
    const input = validate(vehicleSchema, req.body);
    await service.addVehicle(req.user.id, input);
    return res.redirect('/vehicles');
  } catch (err) {
    if (err instanceof ValidationError) {
      return renderForm(res, 400, { values: req.body, errors: err.fields });
    }
    throw err; // the shared error handler deals with 403 and anything unexpected
  }
});

// W-09 filled form (US-VEH-02)
router.get('/:id/edit', async (req, res) => {
  const vehicle = await service.getOwnedVehicle(req.user.id, vehicleIdFrom(req));
  renderForm(res, 200, { vehicle, values: vehicle, errors: {} });
});

// Update (US-VEH-02)
router.post('/:id', async (req, res) => {
  const id = vehicleIdFrom(req);
  try {
    const input = validate(vehicleSchema, req.body);
    await service.updateVehicle(req.user.id, id, input);
    return res.redirect('/vehicles');
  } catch (err) {
    if (err instanceof ValidationError) {
      return renderForm(res, 400, { vehicle: { id }, values: req.body, errors: err.fields });
    }
    throw err;
  }
});

// Archive: the W-10 confirmation posts here (US-VEH-03)
router.post('/:id/archive', async (req, res) => {
  try {
    await service.archiveVehicle(req.user.id, vehicleIdFrom(req));
    return res.redirect('/vehicles');
  } catch (err) {
    if (err instanceof ConflictError) {
      // W-10 blocked state (BR-43)
      const vehicles = await service.listMyVehicles(req.user.id);
      return res.status(409).render(LIST, {
        vehicles,
        blockedMessage: 'Cancel or complete this vehicle’s booking first.',
      });
    }
    throw err;
  }
});
