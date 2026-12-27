// T-65.4, F/C-6.1: SQL for the scheduled booking transitions only.

/** BR-45: the production sweep cutoff comes from PostgreSQL, never the host clock. */
export async function databaseNow(db) {
  const { rows } = await db.query('SELECT now() AS instant');
  return rows[0].instant;
}

/**
 * Lock due bookings in a stable order; another worker or a payment holding the
 * booking lock is skipped until a later tick. Check payments in a subsequent
 * statement, after these locks, so READ COMMITTED sees newly committed deposits.
 * Both transitions only release capacity, so no day or bay locks are acquired.
 * @param {Date} cutoff Database instant, or the injected test clock.
 * @param {object} db Shared transaction client.
 * @returns {Promise<{id: string, status: string}[]>} No customer or payment data.
 */
export async function lockDueBookings(cutoff, db) {
  const { rows } = await db.query(
    `SELECT id, status FROM booking
     WHERE (status = 'PENDING_PAYMENT' AND expires_at < $1::timestamptz)
        OR (status = 'REASSIGNMENT_REQUIRED' AND start_at < $1::timestamptz)
     ORDER BY id FOR UPDATE SKIP LOCKED`,
    [cutoff],
  );
  return rows.map((row) => ({ id: row.id, status: row.status }));
}

/**
 * TR-03 / BR-20: guard status and cutoff; clear the hold-only timestamp.
 * The service checked payments through its public interface under this booking lock.
 * Deposit creation takes the same booking lock, so it cannot start between these steps.
 */
export async function expireLapsedHold(bookingId, cutoff, db) {
  const { rowCount } = await db.query(
    `UPDATE booking b SET status = 'EXPIRED', expires_at = NULL, updated_at = now()
     WHERE b.id = $1 AND b.status = 'PENDING_PAYMENT'
       AND b.expires_at < $2::timestamptz`,
    [bookingId, cutoff],
  );
  return rowCount === 1;
}

/** TR-11 / BR-36: release a flagged booking only after its start, without moving money. */
export async function markUnresolved(bookingId, cutoff, db) {
  const { rowCount } = await db.query(
    `UPDATE booking SET status = 'UNRESOLVED', updated_at = now()
     WHERE id = $1 AND status = 'REASSIGNMENT_REQUIRED' AND start_at < $2::timestamptz`,
    [bookingId, cutoff],
  );
  return rowCount === 1;
}
