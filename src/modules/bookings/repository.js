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

// BR-31: only an active booking (BR-04) that has not yet ended can be broken by a
// capacity change. Finished bookings keep their history whatever the garage changes.
const AFFECTABLE_SQL = `${ACTIVE_SQL} AND b.end_at > now()`;

async function exists(db, whereSql, values) {
  db ??= (await import('../../shared/db.js')).pool;
  const { rows } = await db.query(
    `SELECT EXISTS (SELECT 1 FROM booking b WHERE ${whereSql}) AS found`,
    values,
  );
  return rows[0].found;
}

/** BR-31: would closing this garage-local day break an active booking? */
export function hasAffectableOnDay(day, db) {
  return exists(db, `b.day = $1::date AND ${AFFECTABLE_SQL}`, [day]);
}

/** BR-31: would retiring this bay break an active booking? */
export function hasAffectableOnBay(bayNumber, db) {
  return exists(db, `b.bay_number = $1 AND ${AFFECTABLE_SQL}`, [bayNumber]);
}

/**
 * BR-31: would these opening hours break an active booking? A booking is affected
 * if it starts before opening, ends after closing, or falls on a dropped weekday,
 * all read in the garage's time zone (CFG-01, garage_config.time_zone).
 */
export async function hasAffectableOutsideHours(
  { openingTime, closingTime, operatingWeekdays },
  db,
) {
  db ??= (await import('../../shared/db.js')).pool;
  const { rows } = await db.query(
    `SELECT
       EXISTS (SELECT 1 FROM garage_config WHERE id = 1) AS configured,
       EXISTS (
         SELECT 1 FROM booking b CROSS JOIN garage_config g
         WHERE g.id = 1 AND ${AFFECTABLE_SQL}
           AND ((b.start_at AT TIME ZONE g.time_zone)::time < $1::time
             OR (b.end_at AT TIME ZONE g.time_zone)::time > $2::time
             OR EXTRACT(ISODOW FROM b.start_at AT TIME ZONE g.time_zone)::int <> ALL ($3::int[]))
       ) AS found`,
    [openingTime, closingTime, operatingWeekdays],
  );
  // Without the time zone the check would be meaningless, so never answer "no".
  if (!rows[0].configured) throw new Error('The garage_config row is missing. Run the seed.');
  return rows[0].found;
}

/** BR-41: does this customer have an active booking, and is any balance owed? */
export async function blockersForCustomer(customerId, db) {
  db ??= (await import('../../shared/db.js')).pool;
  const { rows } = await db.query(
    `SELECT
       EXISTS (SELECT 1 FROM booking b WHERE b.customer_id = $1 AND ${ACTIVE_SQL}) AS active,
       EXISTS (
         SELECT 1 FROM booking b WHERE b.customer_id = $1 AND b.balance_status = 'OUTSTANDING'
       ) AS owed`,
    [customerId],
  );
  return { hasActiveBookings: rows[0].active, hasOutstandingBalance: rows[0].owed };
}

/**
 * CFG-07, BR-45: the bookable dates, tomorrow to today + horizonDays inclusive,
 * where "today" is the database clock's date in the garage's time zone (CFG-01).
 * @returns {Promise<{ fromDay: string, toDay: string }>}
 */
export async function bookingWindow({ timeZone, horizonDays }, db) {
  db ??= (await import('../../shared/db.js')).pool;
  const { rows } = await db.query(
    `SELECT to_char(today + 1, 'YYYY-MM-DD') AS from_day,
            to_char(today + $2::int, 'YYYY-MM-DD') AS to_day
     FROM (SELECT (now() AT TIME ZONE $1)::date AS today) AS t`,
    [timeZone, horizonDays],
  );
  return { fromDay: rows[0].from_day, toDay: rows[0].to_day };
}

/**
 * BR-01, BR-02: every candidate slot in the window, earliest first. A slot is a
 * date that is an operating weekday and not closed, at one of `startTimes`. Its
 * start and end are exact instants, converted in the garage's time zone so
 * British Summer Time is handled by PostgreSQL.
 * @returns {Promise<{ day: string, time: string, startAt: Date, endAt: Date }[]>}
 */
export async function candidateSlots(
  { timeZone, fromDay, toDay, operatingWeekdays, closedDays, startTimes, durationMinutes },
  db,
) {
  db ??= (await import('../../shared/db.js')).pool;
  const { rows } = await db.query(
    `SELECT to_char(d.day, 'YYYY-MM-DD') AS day,
            t.time,
            (d.day + t.time::time) AT TIME ZONE $1 AS start_at,
            ((d.day + t.time::time) AT TIME ZONE $1) + make_interval(mins => $7::int) AS end_at
     FROM generate_series($2::date, $3::date, interval '1 day') AS g (day_ts)
     CROSS JOIN LATERAL (SELECT g.day_ts::date AS day) AS d
     CROSS JOIN unnest($6::text[]) WITH ORDINALITY AS t (time, position)
     WHERE EXTRACT(ISODOW FROM d.day)::int = ANY ($4::int[])
       AND NOT (d.day = ANY ($5::date[]))
     ORDER BY d.day, t.position`,
    [timeZone, fromDay, toDay, operatingWeekdays, closedDays, startTimes, durationMinutes],
  );
  return rows.map((r) => ({ day: r.day, time: r.time, startAt: r.start_at, endAt: r.end_at }));
}

/**
 * BR-04, BR-05: the active bookings that overlap [startAt, endAt) (BR-03), with only
 * what the availability check needs. Never shown to customers (BR-09).
 * @returns {Promise<{ bayNumber: number, technicianId: string, startAt: Date, endAt: Date }[]>}
 */
export async function activeBookingsBetween(startAt, endAt, db) {
  db ??= (await import('../../shared/db.js')).pool;
  const { rows } = await db.query(
    `SELECT b.bay_number, b.technician_id, b.start_at, b.end_at
     FROM booking b
     WHERE ${ACTIVE_SQL} AND b.start_at < $2 AND b.end_at > $1`,
    [startAt, endAt],
  );
  return rows.map((r) => ({
    bayNumber: r.bay_number,
    technicianId: r.technician_id,
    startAt: r.start_at,
    endAt: r.end_at,
  }));
}
