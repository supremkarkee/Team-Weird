// T-23.1, US-BK-17, CFG-08
// Database operations for garage bay management.

// Retrieve active and retired bays for the settings interface.
export async function listBays(db) {
  const { rows } = await db.query(`
    SELECT
      bay_number AS "bayNumber",
      is_active AS "isActive",
      deactivated_at AS "deactivatedAt"
    FROM bay
    ORDER BY bay_number
  `);

  return rows;
}

// Retrieve the current state after acquiring the bay lock.
export async function getBay(bayNumber, db) {
  const { rows } = await db.query(
    `SELECT
       bay_number AS "bayNumber",
       is_active AS "isActive"
     FROM bay
     WHERE bay_number = $1`,
    [bayNumber],
  );

  return rows[0];
}

// Preserve the bay record and its historical booking references.
// The calling service must hold the bay lock.
export async function setBayActive(bayNumber, active, db) {
  const result = await db.query(
    `UPDATE bay
     SET is_active = $2::boolean,
         deactivated_at = CASE
           WHEN $2 THEN NULL
           ELSE clock_timestamp()
         END
     WHERE bay_number = $1
       AND is_active <> $2`,
    [bayNumber, active],
  );

  if (result.rowCount !== 1) {
    throw new Error('Bay state changed unexpectedly');
  }
}
