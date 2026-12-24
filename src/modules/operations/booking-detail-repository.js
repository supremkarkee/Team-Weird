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

/** T-94 refuses moves once the appointment has begun (BR-36, BR-45). */
export async function hasStarted(startAt, db) {
  const { rows } = await db.query('SELECT now() >= $1::timestamptz AS started', [startAt]);
  return rows[0].started;
}
