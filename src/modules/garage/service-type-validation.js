// T-23.1, US-BK-17
// Server-side validation for garage service management.

import { z } from 'zod';

import { poundsToPence } from '../../shared/money.js';

// Validate a service identifier supplied by an administrator.
const serviceId = z.string().uuid('Select a valid service.');

// Accept only the durations supported by the database.
const durationMinutes = z
  .union([z.enum(['60', '120', '180']), z.literal(60), z.literal(120), z.literal(180)])
  .transform(Number);

// Convert submitted pounds into integer pence using
// the existing shared money implementation.
const price = z
  .string()
  .trim()
  .min(1, 'Enter a service price.')
  .max(32, 'Enter a valid service price.')
  .transform((value, context) => {
    try {
      return poundsToPence(value);
    } catch {
      context.addIssue({
        code: 'custom',
        message: 'Enter a valid price greater than zero.',
      });

      return z.NEVER;
    }
  });

// Only permitted service fields are accepted.
const serviceFields = {
  name: z
    .string()
    .trim()
    .min(1, 'Enter a service name.')
    .max(100, 'Service name must be 100 characters or fewer.'),

  description: z
    .string()
    .trim()
    .max(500, 'Description must be 500 characters or fewer.')
    .optional()
    .transform((value) => value || null),

  durationMinutes,

  price,
};

// Create a new garage service.
export const createServiceSchema = z.object({
  ...serviceFields,
});

// Update an existing garage service.
export const updateServiceSchema = z.object({
  serviceId,
  ...serviceFields,
});

// Deactivate or reactivate an existing service.
export const serviceStatusSchema = z.object({
  serviceId,
});
