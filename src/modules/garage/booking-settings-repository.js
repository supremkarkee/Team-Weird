// T-23.1: Only the four W-36 booking controls and change metadata are writable.
export async function saveBookingSettings(settings, actorId, db) {
  const result = await db.query(
    `UPDATE garage_config
        SET deposit_percent = $1,
            max_active_bookings = $2,
            max_checkout_holds = $3,
            no_show_grace_minutes = $4,
            updated_by = $5,
            updated_at = clock_timestamp()
      WHERE id = 1`,
    [
      settings.depositPercent,
      settings.maxActiveBookings,
      settings.maxCheckoutHolds,
      settings.noShowGraceMinutes,
      actorId,
    ],
  );

  if (result.rowCount !== 1) {
    throw new Error('Garage booking settings update failed');
  }
}
