import { validateVehicleInput } from './validation.js';

export class VehicleForbiddenError extends Error {
  constructor() {
    super('You cannot access that vehicle.');
    this.name = 'VehicleForbiddenError';
    this.status = 403;
  }
}

export class VehicleConflictError extends Error {
  constructor(message = 'The vehicle cannot be changed right now.') {
    super(message);
    this.name = 'VehicleConflictError';
    this.status = 409;
  }
}

export class VehicleValidationError extends Error {
  constructor(fields) {
    super('Check the vehicle details and try again.');
    this.name = 'VehicleValidationError';
    this.status = 400;
    this.fields = fields;
  }
}

export class VehicleIntegrationError extends Error {
  constructor(message) {
    super(message);
    this.name = 'VehicleIntegrationError';
    this.status = 503;
  }
}

function isDuplicateRegistration(error) {
  return (
    error?.code === '23505' &&
    (!error.constraint || error.constraint === 'vehicle_owner_registration_active_uq')
  );
}

function duplicateError() {
  return new VehicleValidationError({
    registrationNumber: 'This registration is already on your account.',
  });
}

function ensureTransaction(withTransaction) {
  if (typeof withTransaction !== 'function') {
    throw new VehicleIntegrationError('The shared database transaction adapter is not wired.');
  }
  return withTransaction;
}

async function logForbidden(securityLog, ownerId, vehicleId) {
  if (typeof securityLog?.record !== 'function') return;
  await securityLog.record({
    eventType: 'ACCESS_DENIED',
    userId: ownerId,
    portal: 'APP',
  });
}

async function assertOwned(vehicle, ownerId, securityLog, vehicleId) {
  if (!vehicle || vehicle.ownerId !== ownerId || vehicle.archivedAt) {
    // Logging is deliberately best-effort: a logging outage must not disclose
    // whether the requested ID exists.
    try {
      await logForbidden(securityLog, ownerId, vehicleId);
    } catch {
      // Keep the same generic response if the shared logger is unavailable.
    }
    throw new VehicleForbiddenError();
  }
  return vehicle;
}

/**
 * Build the vehicle service. `withTransaction` and `bookings` are injected so
 * this module can be tested before the shared #33 database and #39 bookings
 * modules are integrated.
 */
export function createVehicleService({ repository, withTransaction, bookings, securityLog } = {}) {
  if (!repository) throw new TypeError('A vehicle repository must be injected');

  const transaction = withTransaction ?? repository.withTransaction;

  const service = {
    async listMyVehicles(ownerId) {
      return repository.listActiveByOwner(ownerId);
    },

    async addVehicle(ownerId, input) {
      const clean = validateVehicleInput(input);
      try {
        return await repository.insert({ ...clean, ownerId });
      } catch (error) {
        if (isDuplicateRegistration(error)) throw duplicateError();
        throw error;
      }
    },

    async getOwnedVehicle(ownerId, vehicleId, transactionDb) {
      const vehicle = transactionDb
        ? await repository.findByIdForUpdate(vehicleId, transactionDb)
        : await repository.findById(vehicleId);
      return await assertOwned(vehicle, ownerId, securityLog, vehicleId);
    },

    async updateVehicle(ownerId, vehicleId, input) {
      const clean = validateVehicleInput(input);
      const run = ensureTransaction(transaction);
      return run(async (transactionDb) => {
        await service.getOwnedVehicle(ownerId, vehicleId, transactionDb);
        try {
          const updated = await repository.update(vehicleId, { ...clean, ownerId }, transactionDb);
          if (!updated) throw new VehicleForbiddenError();
          return updated;
        } catch (error) {
          if (isDuplicateRegistration(error)) throw duplicateError();
          throw error;
        }
      });
    },

    async archiveVehicle(ownerId, vehicleId) {
      const run = ensureTransaction(transaction);
      if (typeof bookings?.hasActiveBookingForVehicle !== 'function') {
        throw new VehicleIntegrationError(
          'The bookings.hasActiveBookingForVehicle interface is not wired.',
        );
      }

      return run(async (transactionDb) => {
        const vehicle = await service.getOwnedVehicle(ownerId, vehicleId, transactionDb);
        // BR-43. The vehicle row is locked by getOwnedVehicle before this check.
        if (await bookings.hasActiveBookingForVehicle(vehicle.id, { db: transactionDb })) {
          throw new VehicleConflictError('Cancel or complete this vehicle’s booking first.');
        }
        return repository.archive(vehicle.id, transactionDb);
      });
    },
  };
  return service;
}

export { isDuplicateRegistration };
