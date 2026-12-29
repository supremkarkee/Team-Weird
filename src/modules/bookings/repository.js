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
         SELECT 1 FROM booking b WHERE b.customer_id = $1
           AND (b.balance_status = 'OUTSTANDING'
             OR (b.status = 'COMPLETED' AND b.balance_status = 'DEPOSIT_PAID'))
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
 * @returns {Promise<{ id: string, bayNumber: number, technicianId: string, startAt: Date, endAt: Date }[]>}
 */
export async function activeBookingsBetween(startAt, endAt, db) {
  db ??= (await import('../../shared/db.js')).pool;
  const { rows } = await db.query(
    `SELECT b.id, b.bay_number, b.technician_id, b.start_at, b.end_at
     FROM booking b
     WHERE ${ACTIVE_SQL} AND b.start_at < $2 AND b.end_at > $1`,
    [startAt, endAt],
  );
  return rows.map((r) => ({
    id: r.id,
    bayNumber: r.bay_number,
    technicianId: r.technician_id,
    startAt: r.start_at,
    endAt: r.end_at,
  }));
}

// ---------------------------------------------------------------------------
// T-39, US-BK-02: checkout holds. Callers pass the transaction client.

/**
 * BR-08 (decision, 21 Dec 2026): serialise every checkout started by one account,
 * whatever the date, so two tabs cannot both pass the caps. Taken first, before the
 * BR-12 day and bay locks, and released when the transaction ends.
 */
export async function lockCheckoutAccount(accountId, db) {
  await db.query(`SELECT pg_advisory_xact_lock(hashtextextended('checkout:' || $1::text, 0))`, [
    accountId,
  ]);
}

/**
 * BR-08 counts, by BR-04 and the database clock: the account's open checkout holds,
 * and the customer's active bookings (holds included).
 * @returns {Promise<{ holds: number, active: number }>}
 */
export async function checkoutCounts(accountId, db) {
  const { rows } = await db.query(
    `SELECT
       count(*) FILTER (WHERE b.created_by = $1 AND b.status = 'PENDING_PAYMENT'
                          AND b.expires_at > now())::int AS holds,
       count(*) FILTER (WHERE b.customer_id = $1 AND ${ACTIVE_SQL})::int AS active
     FROM booking b
     WHERE b.created_by = $1 OR b.customer_id = $1`,
    [accountId],
  );
  return rows[0];
}

/**
 * BR-07: does this vehicle already have an active booking overlapping [startAt, endAt)
 * (BR-03)? A reschedule passes `excludeBookingId` so the booking does not clash with
 * itself (BR-35).
 */
export async function vehicleHasOverlap(vehicleId, startAt, endAt, db, { excludeBookingId } = {}) {
  return exists(
    db,
    `b.vehicle_id = $1 AND ${ACTIVE_SQL} AND b.start_at < $3 AND b.end_at > $2
     AND ($4::uuid IS NULL OR b.id <> $4::uuid)`,
    [vehicleId, startAt, endAt, excludeBookingId ?? null],
  );
}

/**
 * TR-01, BR-14, BR-30: insert a PENDING_PAYMENT hold that expires CFG-09 after now
 * by the database clock (BR-45). Prices and snapshots come from the caller's server
 * lookups, never from the request (BR-13).
 * @returns {Promise<{ id: string, expiresAt: Date }>}
 */
export async function insertHold(hold, holdSeconds, db) {
  const { rows } = await db.query(
    `INSERT INTO booking (customer_id, vehicle_id, created_by, service_type_id,
       service_name_snapshot, duration_minutes_snapshot, price_pence_snapshot,
       deposit_pence, balance_pence, registration_snapshot, day, start_at, end_at,
       bay_number, technician_id, status, expires_at, admin_note)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15,
       'PENDING_PAYMENT', now() + make_interval(secs => $16::int), $17)
     RETURNING id, expires_at`,
    [
      hold.customerId,
      hold.vehicleId,
      hold.createdBy,
      hold.serviceId,
      hold.serviceName,
      hold.durationMinutes,
      hold.pricePence,
      hold.depositPence,
      hold.balancePence,
      hold.registration,
      hold.day,
      hold.startAt,
      hold.endAt,
      hold.bayNumber,
      hold.technicianId,
      holdSeconds,
      hold.adminNote ?? null,
    ],
  );
  return { id: rows[0].id, expiresAt: rows[0].expires_at };
}

/**
 * W-13: one of the customer's own bookings with what the checkout page shows, read in
 * the garage's time zone. secondsLeft is by the database clock, null once it is not a
 * hold. Undefined if the booking is not this customer's, so the caller can refuse.
 * Bay and technician are never read (BR-09).
 */
export async function findCustomerHold(bookingId, customerId, timeZone, db, admin = false) {
  db ??= (await import('../../shared/db.js')).pool;
  const { rows } = await db.query(
    `SELECT b.id, b.status, b.vehicle_id, b.service_type_id, b.service_name_snapshot,
            b.admin_note, b.registration_snapshot, b.price_pence_snapshot, b.deposit_pence, b.balance_pence,
            to_char(b.day, 'YYYY-MM-DD') AS day,
            to_char(b.start_at AT TIME ZONE $3, 'HH24:MI') AS start_time,
            to_char(b.expires_at AT TIME ZONE $3, 'HH24:MI:SS') AS expires_time,
            b.confirmed_at,
            CASE WHEN b.status = 'PENDING_PAYMENT'
                 THEN greatest(0, floor(extract(epoch FROM b.expires_at - now())))::int END
              AS seconds_left
     FROM booking b
     WHERE b.id = $1 AND ${admin ? '(b.customer_id IS NULL AND b.created_by = $2)' : 'b.customer_id = $2'}`,
    [bookingId, customerId, timeZone],
  );
  const r = rows[0];
  return (
    r && {
      id: r.id,
      status: r.status,
      ...(admin ? { adminNote: r.admin_note } : {}),
      vehicleId: r.vehicle_id,
      serviceId: r.service_type_id,
      serviceName: r.service_name_snapshot,
      registration: r.registration_snapshot,
      pricePence: r.price_pence_snapshot,
      depositPence: r.deposit_pence,
      balancePence: r.balance_pence,
      day: r.day,
      startTime: r.start_time,
      expiresTime: r.expires_time,
      secondsLeft: r.seconds_left,
      confirmedAt: r.confirmed_at,
    }
  );
}

/**
 * BR-21, TR-03: the customer abandons their hold. Guarded: only a PENDING_PAYMENT
 * booking of theirs changes, and expires_at is cleared (booking_expires_at_ck).
 * @returns {Promise<boolean>} whether a row changed
 */
export async function expireCustomerHold(bookingId, customerId, db, admin = false) {
  const { rowCount } = await db.query(
    `UPDATE booking SET status = 'EXPIRED', expires_at = NULL, updated_at = now()
     WHERE id = $1 AND ${admin ? '(customer_id IS NULL AND created_by = $2)' : 'customer_id = $2'} AND status = 'PENDING_PAYMENT'`,
    [bookingId, customerId],
  );
  return rowCount === 1;
}

// ---------------------------------------------------------------------------
// T-40: allocation.

/**
 * BR-11, D-01: each technician's booked minutes on a date, counting every active
 * booking (BR-04, holds included) by its snapshot duration. Technicians with nothing
 * booked are not in the map.
 * @param {string} day YYYY-MM-DD, the booking's garage-local date
 * @returns {Promise<Map<string, number>>}
 */
export async function technicianMinutesOnDay(day, db) {
  db ??= (await import('../../shared/db.js')).pool;
  const { rows } = await db.query(
    `SELECT b.technician_id, sum(b.duration_minutes_snapshot)::int AS minutes
     FROM booking b
     WHERE b.day = $1 AND ${ACTIVE_SQL}
     GROUP BY b.technician_id`,
    [day],
  );
  return new Map(rows.map((r) => [r.technician_id, r.minutes]));
}

// ---------------------------------------------------------------------------
// T-94: admin booking actions.

const SUMMARY_COLUMNS = `b.id, to_char(b.day, 'YYYY-MM-DD') AS day, b.start_at, b.end_at,
  b.service_name_snapshot, b.technician_id, b.bay_number, b.status, b.balance_status,
  b.registration_snapshot`;

/** BookingSummary (bookings/index.js): times as ISO 8601 instants. */
const toSummary = (r) =>
  r && {
    id: r.id,
    day: r.day,
    startAt: r.start_at.toISOString(),
    endAt: r.end_at.toISOString(),
    serviceNameSnapshot: r.service_name_snapshot,
    technicianId: r.technician_id,
    bayNumber: r.bay_number,
    status: r.status,
    balanceStatus: r.balance_status,
    registrationSnapshot: r.registration_snapshot,
  };

/**
 * F/C-3 Q1, BR-32, BR-34: the technician's CONFIRMED bookings that overlap the window,
 * or, with no window, every one that has not yet ended (database clock). Holds and
 * other states are never included. Soonest first.
 * @param {{ startAt: Date, endAt: Date } | null} window
 * @returns {Promise<{ id: string, day: string }[]>}
 */
export async function confirmedForTechnician(technicianId, window, db) {
  db ??= (await import('../../shared/db.js')).pool;
  const { rows } = window
    ? await db.query(
        `SELECT b.id, to_char(b.day, 'YYYY-MM-DD') AS day FROM booking b
         WHERE b.technician_id = $1 AND b.status = 'CONFIRMED'
           AND b.start_at < $3 AND b.end_at > $2
         ORDER BY b.start_at, b.id`,
        [technicianId, window.startAt, window.endAt],
      )
    : await db.query(
        `SELECT b.id, to_char(b.day, 'YYYY-MM-DD') AS day FROM booking b
         WHERE b.technician_id = $1 AND b.status = 'CONFIRMED' AND b.end_at > now()
         ORDER BY b.start_at, b.id`,
        [technicianId],
      );
  return rows;
}

/** One booking under a row lock, after the caller's BR-12 day lock. */
export async function bookingForUpdate(bookingId, db) {
  const { rows } = await db.query(
    `SELECT ${SUMMARY_COLUMNS} FROM booking b WHERE b.id = $1 FOR UPDATE`,
    [bookingId],
  );
  return toSummary(rows[0]);
}

/**
 * BR-33: give a CONFIRMED booking another technician; status, bay and times stay.
 * Guarded on the status and the technician it had.
 * @returns {Promise<object | undefined>} the BookingSummary, or undefined if it had moved on
 */
export async function moveTechnician(bookingId, fromTechnicianId, toTechnicianId, db) {
  const { rows } = await db.query(
    `UPDATE booking b SET technician_id = $3, updated_at = now()
     WHERE b.id = $1 AND b.technician_id = $2 AND b.status = 'CONFIRMED'
     RETURNING ${SUMMARY_COLUMNS}`,
    [bookingId, fromTechnicianId, toTechnicianId],
  );
  return toSummary(rows[0]);
}

/**
 * TR-04: CONFIRMED to REASSIGNMENT_REQUIRED, guarded on the status and the technician.
 * The technician stays until the garage admin resolves it (F/C-3.1).
 * @returns {Promise<object | undefined>} the BookingSummary, or undefined if it had moved on
 */
export async function flagBooking(bookingId, technicianId, db) {
  const { rows } = await db.query(
    `UPDATE booking b SET status = 'REASSIGNMENT_REQUIRED', updated_at = now()
     WHERE b.id = $1 AND b.technician_id = $2 AND b.status = 'CONFIRMED'
     RETURNING ${SUMMARY_COLUMNS}`,
    [bookingId, technicianId],
  );
  return toSummary(rows[0]);
}

/**
 * The booking's date and duration, without a lock: which calendar_day to lock first
 * (BR-12), and the length a reschedule checks its new slot with.
 * @returns {Promise<{ day: string, durationMinutes: number } | undefined>}
 */
export async function bookingDayAndDuration(bookingId, db) {
  db ??= (await import('../../shared/db.js')).pool;
  const { rows } = await db.query(
    `SELECT to_char(b.day, 'YYYY-MM-DD') AS day, b.duration_minutes_snapshot
     FROM booking b WHERE b.id = $1`,
    [bookingId],
  );
  const r = rows[0];
  return r && { day: r.day, durationMinutes: r.duration_minutes_snapshot };
}

/**
 * T-94 part 2: one booking under a row lock for a garage admin action, after the
 * caller's BR-12 day lock. The clock checks use the database clock (BR-45):
 * `started` is start_at at or before now; `noShowDue` is now at or after start +
 * `graceMinutes` (CFG-15, BR-40).
 */
export async function bookingForAdmin(bookingId, graceMinutes, db) {
  const { rows } = await db.query(
    `SELECT ${SUMMARY_COLUMNS}, b.vehicle_id, b.duration_minutes_snapshot,
            b.start_at <= now() AS started,
            now() >= b.start_at + make_interval(mins => $2::int) AS no_show_due
     FROM booking b WHERE b.id = $1 FOR UPDATE`,
    [bookingId, graceMinutes],
  );
  const r = rows[0];
  return (
    r && {
      ...toSummary(r),
      vehicleId: r.vehicle_id,
      durationMinutes: r.duration_minutes_snapshot,
      started: r.started,
      noShowDue: r.no_show_due,
    }
  );
}

/** TR-07, BR-40: CONFIRMED to NO_SHOW. The deposit is kept; balance_status is untouched. */
export async function markNoShow(bookingId, db) {
  const { rows } = await db.query(
    `UPDATE booking b SET status = 'NO_SHOW', no_show_marked_at = now(), updated_at = now()
     WHERE b.id = $1 AND b.status = 'CONFIRMED'
     RETURNING ${SUMMARY_COLUMNS}`,
    [bookingId],
  );
  return toSummary(rows[0]);
}

/**
 * TR-10, BR-26: CONFIRMED or REASSIGNMENT_REQUIRED to CANCELLED_ADMIN, guarded on the
 * status the caller read. Ending the active status frees the bay and technician (BR-04).
 */
export async function cancelByAdmin(bookingId, fromStatus, { actorId, reason, refundPercent }, db) {
  const { rows } = await db.query(
    `UPDATE booking b
     SET status = 'CANCELLED_ADMIN', cancelled_at = now(), cancelled_by = $3,
         cancellation_reason = $4, cancellation_refund_percent = $5, updated_at = now()
     WHERE b.id = $1 AND b.status = $2 AND b.status IN ('CONFIRMED', 'REASSIGNMENT_REQUIRED')
     RETURNING ${SUMMARY_COLUMNS}`,
    [bookingId, fromStatus, actorId, reason, refundPercent],
  );
  return toSummary(rows[0]);
}

/**
 * TR-05, BR-35, BR-47: give a CONFIRMED or REASSIGNMENT_REQUIRED booking its new
 * technician, bay and start; it ends CONFIRMED. The end comes from the duration
 * snapshot, never the caller. Guarded on the status the caller read.
 */
export async function moveBooking(
  bookingId,
  fromStatus,
  { technicianId, bayNumber, day, startAt },
  db,
) {
  const { rows } = await db.query(
    `UPDATE booking b
     SET status = 'CONFIRMED', technician_id = $3, bay_number = $4, day = $5::date,
         start_at = $6, end_at = $6::timestamptz + make_interval(mins => b.duration_minutes_snapshot),
         updated_at = now()
     WHERE b.id = $1 AND b.status = $2 AND b.status IN ('CONFIRMED', 'REASSIGNMENT_REQUIRED')
     RETURNING ${SUMMARY_COLUMNS}`,
    [bookingId, fromStatus, technicianId, bayNumber, day, startAt],
  );
  return toSummary(rows[0]);
}

/** An instant as the garage's local date and HH:MM time (CFG-01). */
export async function localDayAndTime(instant, timeZone, db) {
  db ??= (await import('../../shared/db.js')).pool;
  const { rows } = await db.query(
    `SELECT to_char($1::timestamptz AT TIME ZONE $2, 'YYYY-MM-DD') AS day,
            to_char($1::timestamptz AT TIME ZONE $2, 'HH24:MI') AS time`,
    [instant, timeZone],
  );
  return rows[0];
}

// ---------------------------------------------------------------------------
// T-41: paying the deposit (US-BK-03, F/C-1). Callers pass the transaction client.

/**
 * The customer's booking under a row lock, with what paying needs. `holdValid` is BR-15 by
 * the database clock: still PENDING_PAYMENT and not past expires_at. `startsInFuture`, by
 * the same clock (BR-45), is for a late deposit (T-42.2, EC-42). Undefined if the booking
 * is not this customer's.
 */
export async function bookingForPayment(bookingId, customerId, db, admin = false) {
  const { rows } = await db.query(
    `SELECT b.id, b.status, b.deposit_pence, to_char(b.day, 'YYYY-MM-DD') AS day,
            b.start_at, b.end_at, b.bay_number, b.technician_id, b.service_name_snapshot,
            b.registration_snapshot, b.vehicle_id, b.duration_minutes_snapshot,
            (b.status = 'PENDING_PAYMENT' AND b.expires_at > now()) AS hold_valid,
            (b.start_at > now()) AS starts_in_future
     FROM booking b WHERE b.id = $1 AND ${admin ? '(b.customer_id IS NULL AND b.created_by = $2)' : 'b.customer_id = $2'}
     FOR UPDATE`,
    [bookingId, customerId],
  );
  const r = rows[0];
  return (
    r && {
      id: r.id,
      status: r.status,
      depositPence: r.deposit_pence,
      day: r.day,
      startAt: r.start_at,
      endAt: r.end_at,
      bayNumber: r.bay_number,
      technicianId: r.technician_id,
      serviceName: r.service_name_snapshot,
      registration: r.registration_snapshot,
      vehicleId: r.vehicle_id,
      durationMinutes: r.duration_minutes_snapshot,
      holdValid: r.hold_valid,
      startsInFuture: r.starts_in_future,
    }
  );
}

/**
 * TR-02: the hold becomes CONFIRMED with the deposit paid. Guarded on PENDING_PAYMENT.
 * expires_at is cleared (booking_expires_at_ck); confirmed_at starts the CFG-12 window.
 */
export async function confirmHold(bookingId, db) {
  const { rowCount } = await db.query(
    `UPDATE booking
     SET status = 'CONFIRMED', confirmed_at = now(), expires_at = NULL,
         balance_status = 'DEPOSIT_PAID', updated_at = now()
     WHERE id = $1 AND status = 'PENDING_PAYMENT'`,
    [bookingId],
  );
  return rowCount === 1;
}

// ---------------------------------------------------------------------------
// T-53: the customer's own cancellation (US-BK-04, US-BK-05, F/C-2.1).

// BR-23, CFG-12, BR-45: $3 is the window in minutes, from confirmed_at, by the database clock.
const CANCEL_WINDOW_SQL = `b.confirmed_at + make_interval(mins => $3::int) AS cancel_until,
            coalesce(now() <= b.confirmed_at + make_interval(mins => $3::int), false)
              AS inside_window`;

/**
 * One of the customer's own bookings with what W-17 shows. `insideWindow` is BR-23 by the
 * database clock (BR-45): no more than `windowMinutes` (CFG-12) since confirmed_at. `lock`
 * takes the row lock, for the cancel transaction. Undefined if the booking is not this
 * customer's. Bay and technician are never read (BR-09).
 */
export async function bookingForSelfCancel(
  { bookingId, customerId, windowMinutes, timeZone },
  db,
  { lock = false } = {},
) {
  db ??= (await import('../../shared/db.js')).pool;
  const { rows } = await db.query(
    `SELECT b.id, b.status, b.service_name_snapshot, b.registration_snapshot, b.deposit_pence,
            to_char(b.day, 'YYYY-MM-DD') AS day,
            to_char(b.start_at AT TIME ZONE $4, 'HH24:MI') AS start_time,
            ${CANCEL_WINDOW_SQL}
     FROM booking b
     WHERE b.id = $1 AND b.customer_id = $2
     ${lock ? 'FOR UPDATE' : ''}`,
    [bookingId, customerId, windowMinutes, timeZone],
  );
  const r = rows[0];
  return (
    r && {
      id: r.id,
      status: r.status,
      serviceName: r.service_name_snapshot,
      registration: r.registration_snapshot,
      depositPence: r.deposit_pence,
      day: r.day,
      startTime: r.start_time,
      cancelUntil: r.cancel_until,
      insideWindow: r.inside_window,
    }
  );
}

/**
 * TR-08, TR-09: CONFIRMED or REASSIGNMENT_REQUIRED to CUSTOMER_CANCELLED, guarded on the
 * owner and the status the caller read. Ending the active status frees the bay and
 * technician (BR-04). The reason and refund % are for admin cancellations only (ERD §4).
 * @returns {Promise<boolean>} whether the row changed
 */
export async function cancelByCustomer(bookingId, customerId, fromStatus, db) {
  const { rowCount } = await db.query(
    `UPDATE booking
     SET status = 'CUSTOMER_CANCELLED', cancelled_at = now(), cancelled_by = $2,
         updated_at = now()
     WHERE id = $1 AND customer_id = $2 AND status = $3
       AND status IN ('CONFIRMED', 'REASSIGNMENT_REQUIRED')`,
    [bookingId, customerId, fromStatus],
  );
  return rowCount === 1;
}

// ---------------------------------------------------------------------------
// T-98: the garage admin's booking reads (US-GAD-01), behind bookings.find and .get.

/**
 * US-GAD-01 AC1, AC3, BR-36: bookings matching every filter given (validated by the
 * caller), REASSIGNMENT_REQUIRED first, then soonest start, then ID. Each filter is a
 * parameter; one that is not given matches everything. No contact details, notes or money.
 * @returns {Promise<object[]>} BookingSummary
 */
export async function findBookings(filters, db, { activeOnly = false } = {}) {
  db ??= (await import('../../shared/db.js')).pool;
  const { rows } = await db.query(
    `SELECT ${SUMMARY_COLUMNS}
     FROM booking b
     WHERE ($1::date IS NULL OR b.day >= $1::date)
       ${activeOnly === true ? `AND ${ACTIVE_SQL}` : ''}
       AND ($2::date IS NULL OR b.day <= $2::date)
       AND ($3::text IS NULL OR b.status = $3::text)
       AND ($4::uuid IS NULL OR b.technician_id = $4::uuid)
       AND ($5::int IS NULL OR b.bay_number = $5::int)
       AND ($6::text IS NULL
            OR upper(regexp_replace(b.registration_snapshot, '\\s', '', 'g')) = $6::text)
     ORDER BY (b.status = 'REASSIGNMENT_REQUIRED') DESC, b.start_at, b.id`,
    [
      filters.fromDay ?? null,
      filters.toDay ?? null,
      filters.status ?? null,
      filters.technicianId ?? null,
      filters.bayNumber ?? null,
      filters.registrationNumber ?? null,
    ],
  );
  return rows.map(toSummary);
}

/**
 * US-GAD-01 AC2, BR-46: one booking's summary with the vehicle it is for (customer
 * bookings) and the garage's note (admin bookings). Undefined if there is no such booking.
 */
export async function bookingDetail(bookingId, db) {
  db ??= (await import('../../shared/db.js')).pool;
  const { rows } = await db.query(
    `SELECT ${SUMMARY_COLUMNS}, b.vehicle_id, b.customer_id, b.admin_note
     FROM booking b WHERE b.id = $1`,
    [bookingId],
  );
  const r = rows[0];
  return (
    r && {
      summary: toSummary(r),
      vehicleId: r.vehicle_id,
      // BR-46: the note belongs to the garage's own bookings; a customer booking has none.
      adminNote: r.customer_id === null ? r.admin_note : null,
    }
  );
}

// ---------------------------------------------------------------------------
// T-42.2: the late payment path (F/C-6.2, BR-16). Callers pass the transaction client.

/**
 * TR-02 for a deposit that landed late (BR-16): the hold becomes CONFIRMED in the bay and
 * with the technician re-checked under the caller's locks, which may be new ones.
 * Guarded on PENDING_PAYMENT, whether or not expires_at has passed; expires_at is cleared
 * (booking_expires_at_ck) and confirmed_at starts the CFG-12 window.
 * @returns {Promise<boolean>} whether the row changed
 */
export async function confirmLateHold(bookingId, { bayNumber, technicianId }, db) {
  const { rowCount } = await db.query(
    `UPDATE booking
     SET status = 'CONFIRMED', bay_number = $2, technician_id = $3, confirmed_at = now(),
         expires_at = NULL, balance_status = 'DEPOSIT_PAID', updated_at = now()
     WHERE id = $1 AND status = 'PENDING_PAYMENT'`,
    [bookingId, bayNumber, technicianId],
  );
  return rowCount === 1;
}

// ---------------------------------------------------------------------------
// T-54: My bookings (US-BK-07, W-15).

/**
 * US-BK-07 AC1: this customer's bookings matching every filter given (validated by the
 * caller), latest date first. Each filter is a parameter (NFR-SEC-02); one that is not given
 * matches everything, except that EXPIRED checkouts, which never became bookings, are listed
 * only when asked for. `search` is plain text found in the service name or, ignoring spaces,
 * the registration. Bay and technician are never read (BR-09).
 * @returns {Promise<{ id: string, status: string, day: string, startTime: string,
 *   serviceName: string, registration: string }[]>}
 */
export async function findCustomerBookings(customerId, filters, timeZone, db) {
  db ??= (await import('../../shared/db.js')).pool;
  const { rows } = await db.query(
    `SELECT b.id, b.status, b.service_name_snapshot, b.registration_snapshot,
            to_char(b.day, 'YYYY-MM-DD') AS day,
            to_char(b.start_at AT TIME ZONE $2, 'HH24:MI') AS start_time
     FROM booking b
     WHERE b.customer_id = $1
       AND (b.status = $3::text OR ($3::text IS NULL AND b.status <> 'EXPIRED'))
       AND ($4::date IS NULL OR b.day >= $4::date)
       AND ($5::date IS NULL OR b.day <= $5::date)
       AND ($6::text IS NULL
            OR strpos(lower(b.service_name_snapshot), lower($6::text)) > 0
            OR strpos(upper(regexp_replace(b.registration_snapshot, '\\s', '', 'g')),
                      upper(regexp_replace($6::text, '\\s', '', 'g'))) > 0)
     ORDER BY b.start_at DESC, b.id`,
    [
      customerId,
      timeZone,
      filters.status ?? null,
      filters.fromDay ?? null,
      filters.toDay ?? null,
      filters.search ?? null,
    ],
  );
  return rows.map(toCustomerBooking);
}

/**
 * T-100, W-07: this customer's bookings still to come, or under way now, soonest first. "Now" is
 * the database clock (BR-45). Bay and technician are never read (BR-09).
 * @returns {Promise<object[]>} the same shape as findCustomerBookings
 */
export async function findUpcomingBookings(customerId, timeZone, db) {
  db ??= (await import('../../shared/db.js')).pool;
  const { rows } = await db.query(
    `SELECT b.id, b.status, b.service_name_snapshot, b.registration_snapshot,
            to_char(b.day, 'YYYY-MM-DD') AS day,
            to_char(b.start_at AT TIME ZONE $2, 'HH24:MI') AS start_time
     FROM booking b
     WHERE b.customer_id = $1
       AND b.status IN ('CONFIRMED', 'REASSIGNMENT_REQUIRED')
       AND b.end_at > now()
     ORDER BY b.start_at, b.id`,
    [customerId, timeZone],
  );
  return rows.map(toCustomerBooking);
}

const toCustomerBooking = (r) => ({
  id: r.id,
  status: r.status,
  day: r.day,
  startTime: r.start_time,
  serviceName: r.service_name_snapshot,
  registration: r.registration_snapshot,
});

// ---------------------------------------------------------------------------
// T-55: the customer's booking detail (US-BK-08, W-16).

/**
 * One of the customer's own bookings with everything W-16 shows: the snapshots taken when it
 * was booked (BR-30), the self-cancel window (BR-23) and, once completed, the service record.
 * Undefined if the booking is not this customer's. The bay, the technician and the garage's
 * cancellation reason are never read.
 */
export async function customerBookingDetail(
  { bookingId, customerId, windowMinutes, timeZone },
  db,
) {
  db ??= (await import('../../shared/db.js')).pool;
  const { rows } = await db.query(
    `SELECT b.id, b.status, b.balance_status, b.service_name_snapshot,
            b.duration_minutes_snapshot, b.price_pence_snapshot, b.balance_pence,
            b.registration_snapshot, b.cancelled_at, to_char(b.day, 'YYYY-MM-DD') AS day,
            to_char(b.start_at AT TIME ZONE $4, 'HH24:MI') AS start_time,
            ${CANCEL_WINDOW_SQL},
            r.work_notes, r.mileage_at_service, r.completed_at
     FROM booking b
     LEFT JOIN service_record r ON r.booking_id = b.id
     WHERE b.id = $1 AND b.customer_id = $2`,
    [bookingId, customerId, windowMinutes, timeZone],
  );
  const r = rows[0];
  return (
    r && {
      id: r.id,
      status: r.status,
      balanceStatus: r.balance_status,
      serviceName: r.service_name_snapshot,
      durationMinutes: r.duration_minutes_snapshot,
      pricePence: r.price_pence_snapshot,
      balancePence: r.balance_pence,
      registration: r.registration_snapshot,
      cancelledAt: r.cancelled_at,
      day: r.day,
      startTime: r.start_time,
      cancelUntil: r.cancel_until,
      insideWindow: r.inside_window,
      serviceRecord: r.completed_at && {
        workNotes: r.work_notes,
        mileage: r.mileage_at_service,
        completedAt: r.completed_at,
      },
    }
  );
}

// T-66: recover the original checkout owner without inventing a user session.
export async function checkoutOwner(bookingId, db) {
  db ??= (await import('../../shared/db.js')).pool;
  const {
    rows: [row],
  } = await db.query('SELECT customer_id, created_by FROM booking WHERE id = $1', [bookingId]);
  return row && { id: row.customer_id ?? row.created_by, admin: row.customer_id === null };
}
