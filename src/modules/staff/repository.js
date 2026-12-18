// SQL only (CONTRIBUTING §3). Every function accepts an optional database
// connection so callers can read through an existing transaction.
import { pool } from '../../shared/db.js';

const TECHNICIAN_COLUMNS = 'u.id, sp.full_name';

const toTechnician = (row) => ({
  id: row.id,
  fullName: row.full_name,
});

/**
 * Read the active technician accounts needed by availability and allocation.
 *
 * @param {Pick<import('pg').PoolClient, 'query'>} [db] Pool or transaction client.
 * @returns {Promise<Array<{id: string, fullName: string}>>} Technicians ordered
 *   by name and then UUID.
 */
export async function listActiveTechnicians(db = pool) {
  const { rows } = await db.query(
    `SELECT ${TECHNICIAN_COLUMNS}
     FROM app_user AS u
     INNER JOIN staff_profile AS sp ON sp.user_id = u.id
     WHERE u.role = 'TECHNICIAN' AND u.status = 'ACTIVE'
     ORDER BY sp.full_name ASC, u.id ASC`,
  );
  return rows.map(toTechnician);
}
