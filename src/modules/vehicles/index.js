import { createVehicleRepository } from './repository.js';
import { createVehicleService } from './service.js';
import { createVehicleRouter } from './routes.js';

/**
 * Compose the vehicles module at the application boundary.
 *
 * @param {object} options
 * @param {{query: Function}} options.db Shared #33 database pool/client.
 * @param {Function} options.withTransaction Transaction wrapper from #33.
 * @param {{hasActiveBookingForVehicle: Function}} options.bookings #39 index API.
 * @param {Function} options.csrfProtection Shared #31 CSRF middleware.
 * @param {Function} [options.requireCustomerGuard] Shared #31 APP/customer guard.
 * @param {{record?: Function}} [options.securityLog] Shared security logger.
 */
export function createVehiclesModule(options) {
  const repository = createVehicleRepository({ db: options.db });
  const service = createVehicleService({
    repository,
    withTransaction: options.withTransaction,
    bookings: options.bookings,
    securityLog: options.securityLog,
  });
  const router = createVehicleRouter({
    service,
    csrfProtection: options.csrfProtection,
    requireCustomerGuard: options.requireCustomerGuard,
  });
  return Object.freeze({ repository, service, router });
}

export { createVehicleRepository } from './repository.js';
export { createVehicleService } from './service.js';
export { createVehicleRouter } from './routes.js';
export {
  FUEL_TYPES,
  TRANSMISSION_TYPES,
  normalizeRegistration,
  validateVehicleInput,
  vehicleFieldNames,
  vehicleSchema,
} from './validation.js';
