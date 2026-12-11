import { z } from 'zod';

const thisYear = new Date().getFullYear();

export const FUEL_TYPES = Object.freeze(['PETROL', 'DIESEL', 'HYBRID', 'ELECTRIC']);
export const TRANSMISSION_TYPES = Object.freeze(['MANUAL', 'AUTOMATIC']);

const optionalFormValue = (schema) =>
  z.preprocess((value) => (value === '' || value === null ? undefined : value), schema.optional());

/** Normalise a UK registration before checking or persisting it. */
export function normalizeRegistration(value) {
  return typeof value === 'string' ? value.trim().toUpperCase().replace(/\s+/g, '') : value;
}

/**
 * The object schema is an allowlist. Zod strips request-only fields such as
 * ownerId and _csrf before the service receives them (NFR-SEC-02).
 */
export const vehicleSchema = z.object({
  registrationNumber: z
    .string()
    .transform(normalizeRegistration)
    .pipe(z.string().regex(/^[A-Z0-9]{2,8}$/, 'Enter a valid UK registration')),
  make: z.string().trim().min(1, 'Make is required').max(50, 'Make is too long'),
  model: z.string().trim().min(1, 'Model is required').max(50, 'Model is too long'),
  manufactureYear: z.coerce
    .number()
    .int()
    .min(1900)
    .max(thisYear + 1),
  fuelType: z.enum(FUEL_TYPES),
  transmission: optionalFormValue(z.enum(TRANSMISSION_TYPES)),
  mileage: optionalFormValue(z.coerce.number().int().min(0)),
  vin: optionalFormValue(z.string().trim().toUpperCase().length(17)),
});

/** Validate and return only fields accepted by the vehicle contract. */
export function validateVehicleInput(input) {
  return vehicleSchema.parse(input);
}

export const vehicleFieldNames = Object.freeze(Object.keys(vehicleSchema.shape));
