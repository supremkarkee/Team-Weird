// T-23.1, US-BK-17, W-36
// Database operations for garage operating schedule changes.

/**
 * BR-12 and CFG-07: Return garage-local calendar dates through
 * the inclusive booking horizon, including today.
 */
export async function scheduleDays(db) {
  const { rows } = await db.query(
    `SELECT to_char((statement_timestamp() AT TIME ZONE c.time_zone)::date + n,
                    'YYYY-MM-DD') AS day
     FROM garage_config c
     CROSS JOIN LATERAL generate_series(0, c.horizon_days) AS offsets(n)
     WHERE c.id = 1
     ORDER BY n`,
  );

  return rows.map((row) => row.day);
}

/**
 * Lock the garage configuration after calendar days and bays.
 * Prevent concurrent schedule updates from overwriting each other
 * during the transaction.
 */
export async function lockConfig(db) {
  const result = await db.query('SELECT id FROM garage_config WHERE id = 1 FOR UPDATE');

  if (result.rowCount !== 1) {
    throw new Error('Missing garage configuration');
  }
}

/**
 * Update only the operating schedule and administrator metadata.
 * All submitted values are passed through SQL parameters.
 */
export async function saveSchedule(schedule, actorId, db) {
  const result = await db.query(
    `UPDATE garage_config
     SET operating_days = $1,
         opening_time = $2,
         closing_time = $3,
         updated_by = $4,
         updated_at = now()
     WHERE id = 1`,
    [schedule.operatingDays, schedule.openingTime, schedule.closingTime, actorId],
  );

  if (result.rowCount !== 1) {
    throw new Error('Garage configuration update failed');
  }
}
