// ERD Section 3 Garage setup. SQL only; other modules use garage/index.js.

/**
 * Run a query on the caller's connection, or on the shared pool if none is given.
 * The pool is loaded only when needed, so this file can be imported without app settings.
 * @param {Pick<import('pg').PoolClient, 'query'>} [db] Shared pool or transaction client.
 * @param {string} text SQL with $1, $2 placeholders.
 * @param {unknown[]} [values] Values for the placeholders.
 * @returns {Promise<object[]>} Database rows.
 */
async function select(db, text, values = []) {
  const connection = db ?? (await import('../../shared/db.js')).pool;
  const { rows } = await connection.query(text, values);
  return rows;
}

/** Services that can be booked. Switched-off services are left out (ERD 3). */
export async function listActiveServices(db) {
  const rows = await select(
    db,
    `SELECT id, name, description, duration_minutes, price_pence
     FROM service_type
     WHERE is_active
     ORDER BY duration_minutes, name`,
  );
  return rows.map((r) => ({
    id: r.id,
    name: r.name,
    description: r.description,
    durationMinutes: r.duration_minutes,
    pricePence: r.price_pence,
  }));
}

/** The single settings row (CFG-01, 02, 04, 05, 07, 11 to 15) and contact details (ERD §3). Times come back as HH:MM. */
export async function findSettings(db) {
  const [r] = await select(
    db,
    `SELECT time_zone, operating_days,
            to_char(opening_time, 'HH24:MI') AS opening_time,
            to_char(closing_time, 'HH24:MI') AS closing_time,
            horizon_days, deposit_percent, self_cancel_minutes,
            max_active_bookings, max_checkout_holds, no_show_grace_minutes,
            contact_phone, contact_email, contact_address
     FROM garage_config
     WHERE id = 1`,
  );
  return (
    r && {
      timeZone: r.time_zone,
      operatingDays: r.operating_days,
      openingTime: r.opening_time,
      closingTime: r.closing_time,
      horizonDays: r.horizon_days,
      depositPercent: r.deposit_percent,
      selfCancelMinutes: r.self_cancel_minutes,
      maxActiveBookings: r.max_active_bookings,
      maxCheckoutHolds: r.max_checkout_holds,
      noShowGraceMinutes: r.no_show_grace_minutes,
      contactPhone: r.contact_phone,
      contactEmail: r.contact_email,
      contactAddress: r.contact_address,
    }
  );
}

/** Active bays, lowest number first, the order BR-10 allocates them in (CFG-08). */
export async function listActiveBays(db) {
  const rows = await select(
    db,
    `SELECT bay_number
     FROM bay
     WHERE is_active
     ORDER BY bay_number`,
  );
  return rows.map((r) => ({ bayNumber: r.bay_number }));
}

/** Closed days from fromDay to toDay, both included, as YYYY-MM-DD text (CFG-03, BR-01). */
export async function listClosedDays(fromDay, toDay, db) {
  const rows = await select(
    db,
    `SELECT to_char(day, 'YYYY-MM-DD') AS closed_day, closure_reason
     FROM calendar_day
     WHERE is_closed AND day BETWEEN $1 AND $2
     ORDER BY day`,
    [fromDay, toDay],
  );
  return rows.map((r) => ({ day: r.closed_day, closureReason: r.closure_reason }));
}

/**
 * Technician absences that overlap [startAt, endAt) (BR-03, BR-06). Removed ones are left out.
 * The category is not returned: bookings only needs to know who is away and when.
 */
export async function listUnavailability(startAt, endAt, db) {
  const rows = await select(
    db,
    `SELECT technician_id, start_at, end_at
     FROM technician_unavailability
     WHERE deleted_at IS NULL AND start_at < $2 AND end_at > $1
     ORDER BY start_at, technician_id`,
    [startAt, endAt],
  );
  return rows.map((r) => ({
    technicianId: r.technician_id,
    startAt: r.start_at.toISOString(),
    endAt: r.end_at.toISOString(),
  }));
}

/**
 * Create any missing calendar_day rows, then lock them all, earliest date first (BR-12, ERD 3).
 * A row that does not exist cannot be locked, so the insert must come first (EC-10).
 * Existing rows, including closures, are left unchanged.
 */
export async function lockDays(days, db) {
  await db.query(
    `INSERT INTO calendar_day (day)
     SELECT day FROM unnest($1::date[]) AS wanted (day)
     ORDER BY day
     ON CONFLICT (day) DO NOTHING`,
    [days],
  );
  await db.query(
    `SELECT day FROM calendar_day
     WHERE day = ANY ($1::date[])
     ORDER BY day
     FOR UPDATE`,
    [days],
  );
}

/** Lock the bay rows, lowest number first (BR-12). Returns the numbers that exist. */
export async function lockBays(bayNumbers, db) {
  const { rows } = await db.query(
    `SELECT bay_number FROM bay
     WHERE bay_number = ANY ($1::int[])
     ORDER BY bay_number
     FOR UPDATE`,
    [bayNumbers],
  );
  return rows.map((r) => r.bay_number);
}
