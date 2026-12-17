// T-23.1, US-BK-17
// Database operations for garage service management.

// Retrieve active and inactive garage services.
export async function listServices(db) {
  const { rows } = await db.query(`
    SELECT
      id,
      name,
      description,
      duration_minutes AS "durationMinutes",
      price_pence AS "pricePence",
      is_active AS "isActive"
    FROM service_type
    ORDER BY duration_minutes, name
  `);

  return rows;
}

// Lock the shared configuration before checking service prices.
// Deposit configuration changes must use the same lock order.
export async function lockDepositConfiguration(db) {
  const { rows } = await db.query(`
    SELECT deposit_percent AS "depositPercent"
    FROM garage_config
    WHERE id = 1
    FOR UPDATE
  `);

  if (rows.length !== 1) {
    throw new Error('Garage configuration is unavailable');
  }

  return rows[0].depositPercent;
}

// Lock the selected service before modifying its details.
export async function lockService(serviceId, db) {
  const { rows } = await db.query(
    `SELECT
       id,
       name,
       description,
       duration_minutes AS "durationMinutes",
       price_pence AS "pricePence",
       is_active AS "isActive"
     FROM service_type
     WHERE id = $1
     FOR UPDATE`,
    [serviceId],
  );

  return rows[0];
}

// Create a new active garage service.
export async function insertService(service, db) {
  const { rows } = await db.query(
    `INSERT INTO service_type (
       name,
       description,
       duration_minutes,
       price_pence,
       is_active
     )
     VALUES ($1, $2, $3, $4, true)
     RETURNING id`,
    [service.name, service.description, service.durationMinutes, service.price],
  );

  return rows[0].id;
}

// BR-30: Only update the service catalogue.
// Existing booking snapshots remain unchanged.
export async function updateServiceDetails(service, db) {
  const result = await db.query(
    `UPDATE service_type
     SET name = $2,
         description = $3,
         duration_minutes = $4,
         price_pence = $5,
         updated_at = clock_timestamp()
     WHERE id = $1`,
    [service.serviceId, service.name, service.description, service.durationMinutes, service.price],
  );

  if (result.rowCount !== 1) {
    throw new Error('Service update failed');
  }
}

// Preserve historical service references when switching
// a service off or restoring its availability.
export async function setServiceActive(serviceId, active, db) {
  const result = await db.query(
    `UPDATE service_type
     SET is_active = $2,
         updated_at = clock_timestamp()
     WHERE id = $1
       AND is_active <> $2`,
    [serviceId, active],
  );

  if (result.rowCount !== 1) {
    throw new Error('Service availability changed unexpectedly');
  }
}
