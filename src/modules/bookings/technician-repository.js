// US-BK-09, ERD Section 4: technician reads. No payment or customer account columns.
const JOB_COLUMNS = `b.id, to_char(b.day, 'YYYY-MM-DD') AS day, b.start_at, b.end_at,
  b.bay_number, b.service_name_snapshot, b.registration_snapshot, b.status, b.vehicle_id,
  CASE WHEN b.customer_id IS NULL THEN b.admin_note END AS admin_note`;

const toJob = (row) =>
  row && {
    id: row.id,
    day: row.day,
    startAt: row.start_at.toISOString(),
    endAt: row.end_at.toISOString(),
    bayNumber: row.bay_number,
    serviceName: row.service_name_snapshot,
    registration: row.registration_snapshot,
    status: row.status,
    vehicleId: row.vehicle_id,
    adminNote: row.admin_note,
  };

async function connection(db) {
  return db ?? (await import('../../shared/db.js')).pool;
}

/**
 * US-BK-09 AC1: assignment and filters apply in SQL, before vehicle details are read.
 * @param {string} technicianId Trusted session user's UUID, never a browser filter.
 * @param {{day: string, status?: string}} filters Validated filters.
 * @param {object} [db] Shared pool or caller's connection.
 * @returns {Promise<object[]>} Minimal assigned job records, in chronological order.
 */
export async function listAssignedJobs(technicianId, { day, status }, db) {
  const { rows } = await (
    await connection(db)
  ).query(
    `SELECT ${JOB_COLUMNS} FROM booking b
     WHERE b.technician_id = $1::uuid AND b.day = $2::date
       AND ($3::text IS NULL OR b.status = $3::text)
     ORDER BY b.start_at, b.id`,
    [technicianId, day, status ?? null],
  );
  return rows.map(toJob);
}

/**
 * US-BK-09 AC2: re-check assignment on each read. Missing and foreign IDs return undefined.
 * @param {string} bookingId Validated booking UUID.
 * @param {string} technicianId Trusted session user's UUID.
 * @param {object} [db] Shared pool or caller's connection.
 * @returns {Promise<object|undefined>} Minimal assigned record, without money fields.
 */
export async function findAssignedJob(bookingId, technicianId, db) {
  const { rows } = await (
    await connection(db)
  ).query(
    `SELECT ${JOB_COLUMNS} FROM booking b
     WHERE b.id = $1::uuid AND b.technician_id = $2::uuid`,
    [bookingId, technicianId],
  );
  return toJob(rows[0]);
}

/**
 * CFG-01, BR-45: default the selected date using the database clock in the garage time zone.
 * @param {string} timeZone From garage.getSettings, not a browser parameter.
 * @param {object} [db] Shared pool or caller's connection.
 * @returns {Promise<string>} Garage-local YYYY-MM-DD.
 */
export async function currentJobDay(timeZone, db) {
  const { rows } = await (
    await connection(db)
  ).query("SELECT to_char(now() AT TIME ZONE $1, 'YYYY-MM-DD') AS day", [timeZone]);
  return rows[0].day;
}
