// Public interface of the accounts module (Pair 1). Other modules use only this file.
//
// T-41 adds the two billing functions checkout needs (BR-48); T-48 builds the rest of
// the profile (US-ACC-01) around them. Both take the customer ID from the caller's
// session (req.user.id), never from a request.
import * as repo from './repository.js';

// US-ACC-01 W-18 and US-ACC-02 W-19: app.js mounts this at /profile on the customer portal
export { createProfileRouter } from './routes.js';
// US-ACC-02: the emailed link, at /confirm-email on the customer portal (T-49.3)
export { createConfirmEmailRouter } from './confirm-email-routes.js';

/**
 * W-13: the customer's name and saved billing address, to pre-fill checkout and copy
 * onto invoices (ERD §5). billingAddress is null until one is saved.
 * @param {string} customerId
 * @param {{ db?: Pick<import('pg').PoolClient, 'query'> }} [options]
 * @returns {Promise<{ fullName: string, billingAddress: string | null } | undefined>}
 *   undefined if the customer has no profile
 */
export async function getBillingDetails(customerId, { db } = {}) {
  return repo.findBillingDetails(customerId, db);
}

/**
 * BR-48: save the billing address entered at checkout to the customer's profile, so it
 * is pre-filled next time. Run it in the checkout's transaction. The caller validates
 * the address (1 to 300 characters, trimmed).
 * @param {string} customerId
 * @param {string} billingAddress
 * @param {{ db: Pick<import('pg').PoolClient, 'query'> }} options
 * @throws {Error} if the customer has no profile
 */
export async function saveBillingAddress(customerId, billingAddress, { db }) {
  if (!(await repo.updateBillingAddress(customerId, billingAddress, db))) {
    throw new Error('No customer profile to save the billing address to');
  }
}
