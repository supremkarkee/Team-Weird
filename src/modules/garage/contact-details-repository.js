// T-23.2: only the three contact columns and change metadata are writable.
export async function saveContactDetails(details, actorId, db) {
  const result = await db.query(
    `UPDATE garage_config
        SET contact_phone = $1,
            contact_email = $2,
            contact_address = $3,
            updated_by = $4,
            updated_at = clock_timestamp()
      WHERE id = 1`,
    [details.contactPhone, details.contactEmail, details.contactAddress, actorId],
  );

  if (result.rowCount !== 1) {
    throw new Error('Garage contact details update failed');
  }
}
