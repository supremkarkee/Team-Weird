/** US-GAD-03: only this booking's history, never security events or arbitrary JSON. */
export async function historyForBooking(id, db) {
  const { rows } = await db.query(
    `SELECT occurred_at AS "occurredAt",actor_type AS "actorType",
 actor_role_snapshot AS "actorRole",actor_user_id AS "actorId",action,
 from_state AS "fromState",to_state AS "toState",reason
 FROM audit_event WHERE entity_type='BOOKING' AND entity_id=$1
 ORDER BY occurred_at,id`,
    [id],
  );
  return rows;
}

/** BR-36/40/45: one database instant for both controls. T-94 checks again under lock. */
export async function appointmentTiming(startAt, graceMinutes, db) {
  const { rows } = await db.query(
    `SELECT now() >= $1::timestamptz AS started,
            now() >= $1::timestamptz + make_interval(mins => $2::int) AS due`,
    [startAt, graceMinutes],
  );
  return rows[0];
}
