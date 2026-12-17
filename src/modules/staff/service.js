import * as repo from './repository.js';

/**
 * Return the staff identities that may participate in technician availability
 * and booking allocation (BR-06 and BR-11).
 *
 * The role and status filters are enforced in the repository. The result only
 * contains the UUID and staff display name needed by legitimate staff and
 * booking consumers; authentication data and email addresses are not selected.
 * An empty result is a valid result. Database failures are propagated to the
 * caller so an unavailable database cannot be mistaken for no technicians.
 *
 * @param {{db?: Pick<import('pg').PoolClient, 'query'>}} [options] Optional
 *   shared pool or transaction client.
 * @returns {Promise<Array<{id: string, fullName: string}>>} Active technicians,
 *   ordered by full name and then UUID.
 */
export async function listActiveTechnicians({ db } = {}) {
  return repo.listActiveTechnicians(db);
}
