// T-23.1, US-BK-17, CFG-03
// Database operations for garage closure management.
// The calling service must hold the calendar_day lock.

/**
 * Update the closure status of an existing calendar date.
 * Reopening a date clears its closure metadata without
 * deleting the shared calendar locking row.
 *
 * @param {string} day Calendar date in YYYY-MM-DD format.
 * @param {boolean} closed Requested closure status.
 * @param {string|null} reason Optional closure reason.
 * @param {string} actorId Authenticated administrator ID.
 * @param {object} db Transaction database client.
 * @returns {Promise<void>}
 */
export async function setClosed(day, closed, reason, actorId, db) {
  const result = await db.query(
    `UPDATE calendar_day
     SET is_closed = $2::boolean,
         closure_reason = CASE WHEN $2 THEN $3::text END,
         closed_by = CASE WHEN $2 THEN $4::uuid END,
         closed_at = CASE WHEN $2 THEN clock_timestamp() END
     WHERE day = $1::date
       AND is_closed <> $2`,
    [day, closed, reason, actorId],
  );

  if (result.rowCount !== 1) {
    throw new Error('Calendar day changed unexpectedly');
  }
}
