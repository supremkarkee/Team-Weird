// T-57.3, US-BK-10: booking state and service records stay inside bookings.

/** Lock only an assigned booking; use the database clock for the start boundary (BR-37/45). */
export async function lockAssignedForCompletion(bookingId, technicianId, db) {
  const { rows } = await db.query(
    `SELECT id, vehicle_id, status, balance_pence, start_at <= now() AS started
     FROM booking WHERE id = $1 AND technician_id = $2 FOR UPDATE`,
    [bookingId, technicianId],
  );
  const row = rows[0];
  return (
    row && {
      id: row.id,
      vehicleId: row.vehicle_id,
      status: row.status,
      balancePence: row.balance_pence,
      started: row.started,
    }
  );
}

/** Save the work and optional per-visit mileage before making a gateway call (BR-38). */
export async function insertServiceRecord(booking, technicianId, input, db) {
  await db.query(
    `INSERT INTO service_record (booking_id, vehicle_id, technician_id, work_notes,
       mileage_at_service, completed_at) VALUES ($1,$2,$3,$4,$5,now())`,
    [booking.id, booking.vehicleId, technicianId, input.workNotes, input.mileageAtService ?? null],
  );
}

/** TR-06 is guarded even after locking; this transition only releases capacity. */
export async function markCompleted(bookingId, technicianId, db) {
  const { rowCount } = await db.query(
    `UPDATE booking SET status = 'COMPLETED', updated_at = now()
     WHERE id = $1 AND technician_id = $2 AND status = 'CONFIRMED' AND start_at <= now()`,
    [bookingId, technicianId],
  );
  return rowCount === 1;
}

/** Lock the booking before the payment row, consistently with the first transaction. */
export async function lockCompletionResult(bookingId, db) {
  const { rows } = await db.query(
    "SELECT id FROM booking WHERE id = $1 AND status = 'COMPLETED' FOR UPDATE",
    [bookingId],
  );
  return Boolean(rows[0]);
}

/** Record only the matching completion outcome; never overwrite a different terminal result. */
export async function setCompletionBalance(bookingId, balanceStatus, db) {
  const { rowCount } = await db.query(
    `UPDATE booking SET balance_status = $2, updated_at = now()
     WHERE id = $1 AND status = 'COMPLETED'
       AND (balance_status = 'DEPOSIT_PAID' OR balance_status = $2)`,
    [bookingId, balanceStatus],
  );
  return rowCount === 1;
}

/**
 * W-27: assignment-scoped eligibility and the permitted completion result, without amounts/tokens.
 * @param {string} bookingId Validated job UUID.
 * @param {string} technicianId Trusted session UUID.
 * @param {object} [db] Shared connection.
 * @returns {Promise<object|undefined>} Internal completion view data.
 */
export async function completionView(bookingId, technicianId, db) {
  db ??= (await import('../../shared/db.js')).pool;
  const { rows } = await db.query(
    `SELECT b.status, b.start_at <= now() AS started,
       CASE WHEN b.status = 'COMPLETED' THEN b.balance_status END AS completion_balance,
       r.work_notes, r.mileage_at_service
     FROM booking b LEFT JOIN service_record r ON r.booking_id = b.id
     WHERE b.id = $1 AND b.technician_id = $2`,
    [bookingId, technicianId],
  );
  const row = rows[0];
  return (
    row && {
      status: row.status,
      started: row.started,
      balanceStatus: row.completion_balance,
      workNotes: row.work_notes,
      mileageAtService: row.mileage_at_service,
    }
  );
}
