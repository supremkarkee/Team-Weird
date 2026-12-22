// T-41, BR-48: the customer's billing details. SQL only.
import { pool } from '../../shared/db.js';

/** The customer's name and saved billing address (null if none yet). */
export async function findBillingDetails(customerId, db = pool) {
  const { rows } = await db.query(
    `SELECT full_name, billing_address FROM customer_profile WHERE user_id = $1`,
    [customerId],
  );
  return rows[0] && { fullName: rows[0].full_name, billingAddress: rows[0].billing_address };
}

/** BR-48: keep the address for next time. Returns whether the profile exists. */
export async function updateBillingAddress(customerId, billingAddress, db = pool) {
  const { rowCount } = await db.query(
    `UPDATE customer_profile SET billing_address = $2, updated_at = now() WHERE user_id = $1`,
    [customerId, billingAddress],
  );
  return rowCount === 1;
}
