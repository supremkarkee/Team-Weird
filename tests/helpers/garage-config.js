// T-30.1: the customer home page (W-01) reads the garage settings, but `npm test` only
// migrates garage_test; it does not seed it. Tests that open the home page call this first.
// It adds the seed's settings row only if there is none, so it never changes existing settings.
import assert from 'node:assert/strict';
import { GARAGE_CONFIGURATION as G } from '../../seeds/seed.js';

/** @param {(text: string, values?: unknown[]) => Promise<{ rows: object[] }>} query */
export async function ensureGarageConfig(query) {
  const { rows } = await query('SELECT current_database() AS name');
  assert.equal(rows[0].name, 'garage_test', 'These tests need the garage_test database');
  await query(
    `INSERT INTO garage_config
       (id, time_zone, operating_days, opening_time, closing_time, horizon_days,
        deposit_percent, self_cancel_minutes, max_active_bookings, max_checkout_holds,
        no_show_grace_minutes)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11)
     ON CONFLICT (id) DO NOTHING`,
    [
      G.id,
      G.timeZone,
      G.operatingDays,
      G.openingTime,
      G.closingTime,
      G.horizonDays,
      G.depositPercent,
      G.selfCancelMinutes,
      G.maxActiveBookings,
      G.maxCheckoutHolds,
      G.noShowGraceMinutes,
    ],
  );
}
