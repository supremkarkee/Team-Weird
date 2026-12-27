// T-72.4: W-42 "Checked at" uses the database clock, like every "now" (BR-45). No payment SQL
// here: transactions come from payments.listTransactions (EC-51).
import { pool } from '../../shared/db.js';

/**
 * @param {Pick<import('pg').PoolClient, 'query'>} [db]
 * @returns {Promise<Date>}
 */
export async function databaseNow(db = pool) {
  const { rows } = await db.query('SELECT now() AS now');
  return rows[0].now;
}
