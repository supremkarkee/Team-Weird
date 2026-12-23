// T-57.3 / F/C-4: balance transactions. Tokens stay inside the payments module.

/**
 * Insert once, using the caller's completion transaction (BR-17/18).
 * @param {{bookingId: string, amountPence: number, key: string}} input Server-owned values.
 * @param {object} db Completion transaction client.
 * @returns {Promise<{id: string, status: string, created: boolean}>} No token data.
 */
export async function insertPendingBalance({ bookingId, amountPence, key }, db) {
  const { rows } = await db.query(
    `INSERT INTO payment_transaction (booking_id, type, status, amount_pence, idempotency_key)
     VALUES ($1, 'BALANCE', 'PENDING', $2, $3)
     ON CONFLICT (idempotency_key) DO NOTHING RETURNING id, status`,
    [bookingId, amountPence, key],
  );
  if (rows[0]) return { id: rows[0].id, status: rows[0].status, created: true };
  const existing = await db.query(
    "SELECT id, status FROM payment_transaction WHERE idempotency_key = $1 AND type = 'BALANCE'",
    [key],
  );
  if (!existing.rows[0]) throw new Error('The balance transaction is unavailable');
  return { id: existing.rows[0].id, status: existing.rows[0].status, created: false };
}

/**
 * Read the original paid deposit's encrypted token and billing snapshot, internally only.
 * @param {string} depositKey Canonical booking + DEPOSIT key.
 * @param {object} db Shared connection.
 * @returns {Promise<object|undefined>} Private payment material; never return through index.js.
 */
export async function chargeSource(depositKey, db) {
  const { rows } = await db.query(
    `SELECT d.gateway_payment_token_encrypted AS token_encrypted,
            i.customer_name_snapshot, i.billing_address_snapshot,
            i.registration_snapshot, i.service_name_snapshot
     FROM payment_transaction d
     LEFT JOIN invoice i ON i.transaction_id = d.id AND i.document_type = 'INVOICE'
     WHERE d.idempotency_key = $1 AND d.type = 'DEPOSIT' AND d.status = 'SUCCEEDED'`,
    [depositKey],
  );
  const row = rows[0];
  return (
    row && {
      tokenEncrypted: row.token_encrypted,
      invoice:
        row.customer_name_snapshot != null && row.billing_address_snapshot != null
          ? {
              customerName: row.customer_name_snapshot,
              billingAddress: row.billing_address_snapshot,
              registration: row.registration_snapshot,
              serviceName: row.service_name_snapshot,
            }
          : null,
    }
  );
}

/**
 * Guard the final balance outcome. Repeated settlement cannot issue a second invoice.
 * @param {string} transactionId Balance UUID.
 * @param {{status: 'SUCCEEDED'|'FAILED', reference?: string, errorCode?: string}} outcome Validated result.
 * @param {object} db Outcome transaction client.
 * @returns {Promise<boolean>} Whether this call changed the PENDING row.
 */
export async function recordBalance(transactionId, { status, reference, errorCode }, db) {
  const { rowCount } = await db.query(
    `UPDATE payment_transaction SET status = $2, gateway_tx_ref = $3,
       last_error_code = $4, completed_at = now()
     WHERE id = $1 AND type = 'BALANCE' AND status = 'PENDING'`,
    [transactionId, status, reference ?? null, errorCode ?? null],
  );
  return rowCount === 1;
}
