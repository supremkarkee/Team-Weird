/** BR-45: use the database clock, independent of the server and session time zones. */
export async function todayInLondon(db) {
  const { rows } = await db.query(
    "SELECT to_char(now() AT TIME ZONE 'Europe/London', 'YYYY-MM-DD') AS day",
  );
  return rows[0].day;
}
