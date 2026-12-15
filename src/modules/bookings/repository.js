// ERD Section 4. SQL stays here; other modules use bookings/index.js.

// BR-04: hold expiry is judged by the database clock (BR-45).
export const ACTIVE_SQL = `(b.status IN ('CONFIRMED', 'REASSIGNMENT_REQUIRED')
  OR (b.status = 'PENDING_PAYMENT' AND b.expires_at > now()))`;

/**
 * Check for an active booking without acquiring locks of our own (BR-43).
 * The caller supplies the transaction that already holds the vehicle lock.
 * Resolve the shared pool lazily only if no connection was supplied, so public
 * contracts remain importable without app configuration or database side effects.
 * @param {string} vehicleId Vehicle UUID.
 * @param {Pick<import('pg').PoolClient, 'query'>} [db] Shared pool or caller's client.
 * @returns {Promise<boolean>} Whether any active booking references the vehicle.
 */
export async function hasActiveForVehicle(vehicleId, db) {
  db ??= (await import('../../shared/db.js')).pool;
  const { rows } = await db.query(
    `SELECT EXISTS (
       SELECT 1 FROM booking b WHERE b.vehicle_id = $1 AND ${ACTIVE_SQL}
     ) AS found`,
    [vehicleId],
  );
  return rows[0].found;
}
