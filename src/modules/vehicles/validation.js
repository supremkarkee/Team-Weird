// US-VEH-01 to 03, ERD 2. The schema is the allowlist: any other field in the
// form (ownerId, _csrf, role...) is dropped by validate() (NFR-SEC-02).
import { z } from 'zod';
import { optional } from '../../shared/validate.js'; // turns '' from forms into undefined

const thisYear = new Date().getFullYear();

export const FUEL_TYPES = ['PETROL', 'DIESEL', 'HYBRID', 'ELECTRIC'];
export const TRANSMISSIONS = ['MANUAL', 'AUTOMATIC'];

export const vehicleSchema = z.object({
  // Normalise before checking: "ab12 cde" and "AB12CDE" are the same plate (ERD 2)
  registrationNumber: z
    .string({ message: 'Enter the registration' })
    .trim()
    .transform((s) => s.toUpperCase().replace(/\s+/g, ''))
    .pipe(z.string().regex(/^[A-Z0-9]{2,8}$/, 'Enter a valid UK registration')),
  make: z
    .string({ message: 'Enter the make' })
    .trim()
    .min(1, 'Enter the make')
    .max(50, 'Make must be 50 characters or fewer'),
  model: z
    .string({ message: 'Enter the model' })
    .trim()
    .min(1, 'Enter the model')
    .max(50, 'Model must be 50 characters or fewer'),
  // The exact rule, "no later than next year", lives here; the database check is a wide safety net
  manufactureYear: z.coerce
    .number({ message: 'Enter the year as 4 digits' })
    .int('Enter the year as 4 digits')
    .min(1900, 'Enter a year from 1900')
    .max(thisYear + 1, `Enter a year no later than ${thisYear + 1}`),
  fuelType: z.enum(FUEL_TYPES, { message: 'Choose a fuel type' }),
  transmission: optional(z.enum(TRANSMISSIONS, { message: 'Choose manual or automatic' })),
  mileage: optional(
    z.coerce
      .number({ message: 'Enter mileage as a whole number' })
      .int('Enter mileage as a whole number')
      .min(0, 'Mileage cannot be negative'),
  ),
  vin: optional(z.string().trim().toUpperCase().length(17, 'A VIN is exactly 17 characters')),
});

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** True if the URL :id is shaped like a UUID. Anything else is treated as "not yours" (403). */
export function isVehicleId(value) {
  return typeof value === 'string' && UUID.test(value);
}
