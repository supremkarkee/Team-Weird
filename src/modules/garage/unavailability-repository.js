// Only days open to concurrent allocation need calendar locks (BR-12).
// Do not expand an arbitrary user-supplied span into millions of rows.
export async function allocationDays({ startAt, endAt }, db) {
  const { rows } = await db.query(
    `
 WITH bounds AS (SELECT (now() AT TIME ZONE 'Europe/London')::date AS today, horizon_days FROM garage_config)
 SELECT to_char(today + n, 'YYYY-MM-DD') AS day FROM bounds,
 generate_series(0, horizon_days) AS n
 WHERE today + n BETWEEN ($1::timestamptz AT TIME ZONE 'Europe/London')::date
 AND ($2::timestamptz AT TIME ZONE 'Europe/London')::date
 ORDER BY day`,
    [startAt, endAt],
  );
  return rows.map((row) => row.day);
}

/** BR-32: check the database clock after waiting for locks. */
export async function insertWindow({ technicianId, startAt, endAt, category }, actorId, db) {
  const { rows } = await db.query(
    `
 INSERT INTO technician_unavailability (technician_id,start_at,end_at,category,created_by)
 SELECT $1,$2,$3,$4,$5 WHERE $3::timestamptz > clock_timestamp()
 RETURNING id`,
    [technicianId, startAt, endAt, category, actorId],
  );
  return rows[0];
}
