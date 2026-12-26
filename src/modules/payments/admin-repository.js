// T-64: SQL for the garage admin's money actions (ERD §5). Every write takes the caller's
// transaction client. Card tokens are never read here.

/**
 * The booking's status and balance. `lock` takes the row lock that makes two admins acting
 * on the same booking wait for each other (F/C-2.3, F/C-4.1).
 */
export async function findBooking(bookingId, db, { lock = false } = {}) {
  const { rows } = await db.query(
    `SELECT status, balance_status, balance_pence FROM booking WHERE id = $1
     ${lock ? 'FOR UPDATE' : ''}`,
    [bookingId],
  );
  const r = rows[0];
  return r && { status: r.status, balanceStatus: r.balance_status, balancePence: r.balance_pence };
}

/**
 * BR-27, ERD G-1: each charge the gateway collected, balance first, then deposit, with what
 * has gone back and what may still go back. A PENDING refund counts against the charge, and
 * so does a FAILED one nothing replaces yet: the garage still owes that money (F/C-8).
 * Manual settlements are left out, as the gateway never collected them.
 */
export async function refundableCharges(bookingId, db) {
  const { rows } = await db.query(
    `SELECT t.id, t.amount_pence,
            coalesce(sum(r.amount_pence) FILTER (WHERE r.status = 'SUCCEEDED'), 0)::int
              AS refunded,
            coalesce(sum(r.amount_pence) FILTER (
              WHERE r.status = 'PENDING' OR (r.status = 'FAILED' AND NOT EXISTS (
                SELECT 1 FROM payment_transaction x WHERE x.replaces_transaction_id = r.id
              ))), 0)::int AS unfinished
     FROM payment_transaction t
     LEFT JOIN payment_transaction r ON r.refunds_transaction_id = t.id
     WHERE t.booking_id = $1 AND t.type IN ('BALANCE', 'DEPOSIT') AND t.status = 'SUCCEEDED'
     GROUP BY t.id
     ORDER BY (t.type = 'BALANCE') DESC`,
    [bookingId],
  );
  return rows.map((r) => ({
    id: r.id,
    amountPence: r.amount_pence,
    refundedPence: r.refunded,
    unfinishedPence: r.unfinished,
    refundablePence: Math.max(0, r.amount_pence - r.refunded - r.unfinished),
  }));
}

/** BR-17: how many SERVICE_REFUND keys the booking has used. Rows are never deleted (BR-29). */
export async function countServiceRefundKeys(bookingId, db) {
  const { rows } = await db.query(
    `SELECT count(*)::int AS used FROM payment_transaction
     WHERE booking_id = $1 AND type = 'SERVICE_REFUND' AND idempotency_key IS NOT NULL`,
    [bookingId],
  );
  return rows[0].used;
}

/** BR-18 step 1: a PENDING SERVICE_REFUND row against one charge. */
export async function insertPendingServiceRefund(
  { bookingId, chargeId, amountPence, idempotencyKey, reason, processedBy },
  db,
) {
  const { rows } = await db.query(
    `INSERT INTO payment_transaction (booking_id, type, status, amount_pence, idempotency_key,
       refunds_transaction_id, reason, processed_by)
     VALUES ($1, 'SERVICE_REFUND', 'PENDING', $2, $3, $4, $5, $6) RETURNING id`,
    [bookingId, amountPence, idempotencyKey, chargeId, reason, processedBy],
  );
  return rows[0].id;
}

/** BR-39: a balance collected outside the system. No key and no gateway reference (ERD §5). */
export async function insertManualSettlement(
  { bookingId, amountPence, externalReference, processedBy },
  db,
) {
  const { rows } = await db.query(
    `INSERT INTO payment_transaction (booking_id, type, status, amount_pence,
       external_reference, processed_by, completed_at)
     VALUES ($1, 'MANUAL_SETTLEMENT', 'SUCCEEDED', $2, $3, $4, now()) RETURNING id`,
    [bookingId, amountPence, externalReference, processedBy],
  );
  return rows[0].id;
}

/** US-BK-15 AC1: OUTSTANDING to SETTLED (guarded). The booking's status is not touched. */
export async function settleBalance(bookingId, db) {
  const { rowCount } = await db.query(
    `UPDATE booking SET balance_status = 'SETTLED', updated_at = now()
     WHERE id = $1 AND balance_status = 'OUTSTANDING'`,
    [bookingId],
  );
  return rowCount === 1;
}
