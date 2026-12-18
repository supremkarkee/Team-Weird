// Public read interface of the staff module. Routes and other modules must use
// this contract rather than importing the repository or service directly.

/**
 * Return active technician accounts for availability and allocation (BR-06,
 * BR-11). Only the non-sensitive identity fields needed by those consumers are
 * returned.
 *
 * @param {{db?: Pick<import('pg').PoolClient, 'query'>}} [options] Optional
 *   shared pool or transaction client.
 * @returns {Promise<Array<{id: string, fullName: string}>>} Deterministically
 *   ordered active technicians. Returns `[]` when none exist. Database errors
 *   propagate unchanged.
 */
export { listActiveTechnicians } from './service.js';
