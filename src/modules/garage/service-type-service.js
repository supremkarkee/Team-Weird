// T-23.1, US-BK-17
// Business rules for garage service management.

import { record } from '../../shared/audit.js';

import { pool, withTransaction } from '../../shared/db.js';

import { ForbiddenError, NotFoundError, ValidationError } from '../../shared/errors.js';

import { hasChargeableDeposit } from '../../shared/money.js';

import { validate } from '../../shared/validate.js';

import {
  createServiceSchema,
  updateServiceSchema,
  serviceStatusSchema,
} from './service-type-validation.js';

import {
  listServices,
  lockDepositConfiguration,
  lockService,
  insertService,
  updateServiceDetails,
  setServiceActive,
} from './service-type-repository.js';

// Restrict service management to garage administrators.
function requireGarageAdmin(actor) {
  if (!actor?.id || actor.role !== 'GARAGE_ADMIN') {
    throw new ForbiddenError();
  }
}

// BR-19, EC-26 and EC-29:
// Both the deposit and remaining balance must exceed zero.
function checkDeposit(pricePence, depositPercent) {
  if (!hasChargeableDeposit(pricePence, depositPercent)) {
    throw new ValidationError({
      price: 'The service price must produce a deposit and remaining balance greater than zero.',
    });
  }
}

// Retrieve a service while holding its database lock.
async function requireService(serviceId, db) {
  const service = await lockService(serviceId, db);

  if (!service) {
    throw new NotFoundError('Service not found');
  }

  return service;
}

// Convert duplicate service names into safe validation feedback.
function handleServiceError(error) {
  if (error.code === '23505' && error.constraint === 'service_type_name_uq') {
    throw new ValidationError({
      name: 'A service with this name already exists.',
    });
  }

  throw error;
}

// Record the authenticated administrator and changed fields.
// The audit insert shares the service transaction.
async function auditService(actor, action, serviceId, details, requestId, db) {
  await record(
    {
      actorType: 'USER',
      actorUserId: actor.id,
      actorRoleSnapshot: actor.role,
      action,
      entityType: 'SERVICE_TYPE',
      entityId: serviceId,
      requestId,
      details,
    },
    db,
  );
}

// W-36: Display active and inactive services.
export async function listManagedServices(actor) {
  requireGarageAdmin(actor);

  return listServices(pool);
}

// Create a new service with a chargeable deposit.
export async function createService(actor, form, requestId) {
  requireGarageAdmin(actor);

  const service = validate(createServiceSchema, form);

  try {
    return await withTransaction(async (db) => {
      const depositPercent = await lockDepositConfiguration(db);

      checkDeposit(service.price, depositPercent);

      const serviceId = await insertService(service, db);

      await auditService(
        actor,
        'SERVICE_CREATED',
        serviceId,
        {
          durationMinutes: {
            from: null,
            to: service.durationMinutes,
          },
          pricePence: {
            from: null,
            to: service.price,
          },
          isActive: {
            from: null,
            to: true,
          },
        },
        requestId,
        db,
      );

      return serviceId;
    });
  } catch (error) {
    handleServiceError(error);
  }
}

// BR-30: Modify the service catalogue without changing
// previously created booking snapshots.
export async function updateService(actor, form, requestId) {
  requireGarageAdmin(actor);

  const service = validate(updateServiceSchema, form);

  try {
    return await withTransaction(async (db) => {
      const depositPercent = await lockDepositConfiguration(db);

      const existing = await requireService(service.serviceId, db);

      // Active services must remain chargeable.
      if (existing.isActive) {
        checkDeposit(service.price, depositPercent);
      }

      const details = {};

      // Record whether free-text fields changed without
      // copying potentially sensitive text into the audit log.
      if (existing.name !== service.name) {
        details.nameChanged = true;
      }

      if (existing.description !== service.description) {
        details.descriptionChanged = true;
      }

      if (existing.durationMinutes !== service.durationMinutes) {
        details.durationMinutes = {
          from: existing.durationMinutes,
          to: service.durationMinutes,
        };
      }

      if (existing.pricePence !== service.price) {
        details.pricePence = {
          from: existing.pricePence,
          to: service.price,
        };
      }

      // Avoid unnecessary updates and duplicate audit events.
      if (Object.keys(details).length === 0) {
        return false;
      }

      await updateServiceDetails(service, db);

      await auditService(actor, 'SERVICE_CHANGED', service.serviceId, details, requestId, db);

      return true;
    });
  } catch (error) {
    handleServiceError(error);
  }
}

// Shared implementation for deactivation and reactivation.
async function changeServiceStatus(actor, form, requestId, active) {
  requireGarageAdmin(actor);

  const { serviceId } = validate(serviceStatusSchema, form);

  return withTransaction(async (db) => {
    // Maintain a consistent configuration and service lock order.
    const depositPercent = await lockDepositConfiguration(db);

    const existing = await requireService(serviceId, db);

    // Repeated submissions must not introduce duplicate events.
    if (existing.isActive === active) {
      return false;
    }

    // EC-29: Reactivation must satisfy the current deposit rule.
    if (active) {
      checkDeposit(existing.pricePence, depositPercent);
    }

    await setServiceActive(serviceId, active, db);

    await auditService(
      actor,
      'SERVICE_CHANGED',
      serviceId,
      {
        isActive: {
          from: existing.isActive,
          to: active,
        },
      },
      requestId,
      db,
    );

    return true;
  });
}

// Switch off a service while retaining historical references.
export function deactivateService(actor, form, requestId) {
  return changeServiceStatus(actor, form, requestId, false);
}

// Restore an existing service after validating its price.
export function reactivateService(actor, form, requestId) {
  return changeServiceStatus(actor, form, requestId, true);
}
