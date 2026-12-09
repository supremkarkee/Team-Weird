import { Router } from 'express';
import { ZodError } from 'zod';
import { validateVehicleInput } from './validation.js';
import {
  VehicleForbiddenError,
  VehicleIntegrationError,
  VehicleValidationError,
} from './service.js';

const forbidden = () => Object.assign(new Error('Forbidden'), { status: 403 });

function requireCustomer(req, _res, next) {
  if (req.portal !== 'APP' || req.user?.role !== 'CUSTOMER') return next(forbidden());
  return next();
}

function unavailable(name) {
  return (_req, _res, next) =>
    next(new VehicleIntegrationError(`The shared ${name} middleware is not wired.`));
}

function fieldErrors(error) {
  if (error instanceof VehicleValidationError) return error.fields;
  if (error instanceof ZodError) {
    return Object.fromEntries(error.issues.map((issue) => [issue.path[0], issue.message]));
  }
  return {};
}

function formValues(body = {}) {
  const { _csrf: _ignored, ownerId: _ignoredOwner, ...values } = body;
  return values;
}

function renderForm(res, status, { vehicle, values, errors }) {
  return res.status(status).render('vehicles/form.njk', {
    vehicle,
    values: values ?? vehicle ?? {},
    errors: errors ?? {},
  });
}

/**
 * Build the customer vehicle router. The shared #31 auth and CSRF middleware
 * are injected so this module does not create competing security primitives.
 */
export function createVehicleRouter({ service, csrfProtection, requireCustomerGuard } = {}) {
  if (!service) throw new TypeError('A vehicle service must be injected');
  const router = Router();
  router.use((req, _res, next) => {
    if (req.portal !== 'APP') return next(forbidden());
    return next();
  });
  router.use(requireCustomerGuard ?? requireCustomer);

  const csrf = csrfProtection ?? unavailable('CSRF');

  router.get('/', async (req, res) => {
    const vehicles = await service.listMyVehicles(req.user.id);
    return res.render('vehicles/list.njk', { vehicles });
  });

  router.get('/new', (_req, res) => renderForm(res, 200, { values: {}, errors: {} }));

  router.post('/', csrf, async (req, res, next) => {
    try {
      const clean = validateVehicleInput(req.body);
      await service.addVehicle(req.user.id, clean);
      return res.redirect('/vehicles');
    } catch (error) {
      if (error instanceof ZodError || error instanceof VehicleValidationError) {
        return renderForm(res, 400, {
          values: formValues(req.body),
          errors: fieldErrors(error),
        });
      }
      return next(error);
    }
  });

  router.get('/:id/edit', async (req, res, next) => {
    try {
      const vehicle = await service.getOwnedVehicle(req.user.id, req.params.id);
      return renderForm(res, 200, { vehicle, values: vehicle, errors: {} });
    } catch (error) {
      return next(error);
    }
  });

  router.post('/:id', csrf, async (req, res, next) => {
    try {
      const clean = validateVehicleInput(req.body);
      await service.updateVehicle(req.user.id, req.params.id, clean);
      return res.redirect('/vehicles');
    } catch (error) {
      if (error instanceof ZodError || error instanceof VehicleValidationError) {
        return renderForm(res, 400, {
          values: formValues(req.body),
          errors: fieldErrors(error),
        });
      }
      return next(error);
    }
  });

  router.post('/:id/archive', csrf, async (req, res, next) => {
    try {
      await service.archiveVehicle(req.user.id, req.params.id);
      return res.redirect('/vehicles');
    } catch (error) {
      return next(error);
    }
  });

  return router;
}

export { fieldErrors, formValues, requireCustomer };
