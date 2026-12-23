// US-ACC-01 Keep my details up to date (W-18). Business rules live here (CONTRIBUTING §3).
// The customer ID always comes from the caller's session (req.user.id), never a form.
// No audit event: ERD §7 does not list profile changes.
import { NotFoundError } from '../../shared/errors.js';
import * as repo from './repository.js';

/**
 * US-ACC-01 AC1: the customer's own details for W-18.
 * @param {string} customerId from req.user.id
 * @returns {Promise<{ email: string, fullName: string, phoneNumber: string, billingAddress: string | null }>}
 */
export async function getProfile(customerId) {
  const profile = await repo.findProfile(customerId);
  if (!profile) throw new NotFoundError('No customer profile');
  return profile;
}

/**
 * US-ACC-01 AC2, AC3: save the customer's own name, phone and billing address. Invoices
 * already issued keep their own copy (ERD §5); later ones use these details.
 * @param {string} customerId from req.user.id
 * @param {{ fullName: string, phoneNumber: string, billingAddress?: string }} input validated
 */
export async function updateProfile(customerId, { fullName, phoneNumber, billingAddress }) {
  const saved = await repo.updateProfile(customerId, {
    fullName,
    phoneNumber,
    billingAddress: billingAddress ?? null,
  });
  if (!saved) throw new NotFoundError('No customer profile');
}
