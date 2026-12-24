// T-58.3, US-BK-12, BR-45, CFG-01, W-32, #96
// Convert garage-local appointment times into UTC instants.

/**
 * Resolve a local appointment date and time using PostgreSQL
 * and the configured garage time zone.
 *
 * Reject missing or ambiguous local times during UK
 * daylight-saving transitions.
 *
 * @param {string} day Validated YYYY-MM-DD date.
 * @param {string} time Validated HH:00 appointment time.
 * @param {string} timeZone Trusted garage configuration.
 * @param {{db?: object}} [options] Optional database connection.
 * @returns {Promise<string|null>} UTC timestamp or null.
 */
export async function resolveAppointmentStart(day, time, timeZone, { db } = {}) {
  db ??= (await import('../../shared/db.js')).pool;

  const { rows } = await db.query(
    `WITH requested AS (
       SELECT ($1::date + $2::time) AS local_time
     ),
     resolved AS (
       SELECT
         local_time,
         local_time AT TIME ZONE $3 AS instant
       FROM requested
     )
     SELECT instant AS start_at
     FROM resolved
     WHERE (instant AT TIME ZONE $3) = local_time
       AND ((instant - interval '1 hour') AT TIME ZONE $3) <> local_time
       AND ((instant + interval '1 hour') AT TIME ZONE $3) <> local_time`,
    [day, time, timeZone],
  );

  return rows[0]?.start_at.toISOString() ?? null;
}
