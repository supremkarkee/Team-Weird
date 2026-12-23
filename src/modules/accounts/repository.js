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

/** US-ACC-01 AC1: what W-18 shows. undefined if the customer has no profile. */
export async function findProfile(customerId, db = pool) {
  const { rows } = await db.query(
    `SELECT u.email, p.full_name, p.phone_number, p.billing_address
     FROM customer_profile p JOIN app_user u ON u.id = p.user_id
     WHERE p.user_id = $1`,
    [customerId],
  );
  const r = rows[0];
  return (
    r && {
      email: r.email,
      fullName: r.full_name,
      phoneNumber: r.phone_number,
      billingAddress: r.billing_address,
    }
  );
}

/**
 * US-ACC-01 AC2: save the editable details. The WHERE uses only the ID the service was
 * given (the session's), so no other profile can change (AC3). Returns whether it existed.
 */
export async function updateProfile(
  customerId,
  { fullName, phoneNumber, billingAddress },
  db = pool,
) {
  const { rowCount } = await db.query(
    `UPDATE customer_profile
     SET full_name = $2, phone_number = $3, billing_address = $4, updated_at = now()
     WHERE user_id = $1`,
    [customerId, fullName, phoneNumber, billingAddress],
  );
  return rowCount === 1;
}

/** T-50.3: lock the customer's profile row for the deletion transaction. */
export async function lockProfile(customerId, db) {
  const { rows } = await db.query(
    'SELECT anonymised_at FROM customer_profile WHERE user_id = $1 FOR UPDATE',
    [customerId],
  );
  return rows[0] && { anonymisedAt: rows[0].anonymised_at };
}

/**
 * US-ACC-03 AC2, ERD §2: overwrite the profile. The name becomes "Deleted customer" (the
 * column needs 2 to 100 characters), the phone number is emptied and the billing address
 * removed. Invoices keep their own copy (ERD §5, AC3).
 */
export async function anonymiseProfile(customerId, db) {
  await db.query(
    `UPDATE customer_profile
     SET full_name = 'Deleted customer', phone_number = '', billing_address = NULL,
         anonymised_at = now(), updated_at = now()
     WHERE user_id = $1`,
    [customerId],
  );
}
