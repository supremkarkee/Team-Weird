/** BR-45: use the database clock, independent of the server and session time zones. */
export async function todayInLondon(db) {
  const { rows } = await db.query(
    "SELECT to_char(now() AT TIME ZONE 'Europe/London', 'YYYY-MM-DD') AS day",
  );
  return rows[0].day;
}

// W-29, CFG-01, BR-45. Module-owned business records are read through their APIs.

/**
 * Default the date selector using the database clock in the garage's time zone.
 * @param {string} timeZone Garage setting, never supplied by a query parameter.
 * @param {{db?: Pick<import('pg').PoolClient, 'query'>}} [options]
 * @returns {Promise<string>} Garage-local YYYY-MM-DD.
 */
export async function currentGarageDay(timeZone, { db } = {}) {
  db ??= (await import('../../shared/db.js')).pool;
  const { rows } = await db.query("SELECT to_char(now() AT TIME ZONE $1, 'YYYY-MM-DD') AS day", [
    timeZone,
  ]);
  return rows[0].day;
}
