// T-43.2, BR-43: the vehicle locking agreement between vehicles (Pair 1) and bookings
// (Pair 2). Booking creation locks the vehicle row FOR SHARE and refuses an archived
// vehicle; archiving locks it FOR UPDATE and refuses a vehicle with an active booking.
// Done when: a test runs both at once and the result is always consistent.
//
// Real concurrency needs several connections, so this file uses a schema of its own
// (helpers/own-schema.js). Nothing reaches the public tables.
import assert from 'node:assert/strict';
import { after, beforeEach, test } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { createOwnSchema } from './helpers/own-schema.js';

const own = await createOwnSchema('t43_lock', [
  'garage_config',
  'bay',
  'calendar_day',
  'technician_unavailability',
  'app_user',
  'staff_profile',
  'customer_profile',
  'vehicle',
  'booking',
  'audit_event',
]);

const { pool } = await import('../../../shared/db.js');
const { ConflictError, ForbiddenError } = await import('../../../shared/errors.js');
const { startCheckout } = await import('../service.js');
const { archiveVehicle } = await import('../../vehicles/service.js');

const ME = '00000000-0000-4000-8000-0000000043a1';
const TECH = '00000000-0000-4000-8000-0000000043a2';
const SERVICE = '11111111-1111-4111-8111-1111111143a3';
const CAR = '33333333-3333-4333-8333-3333333343a4';
const actor = Object.freeze({ id: ME, role: 'CUSTOMER' });

after(async () => {
  await pool.end();
  await own.drop();
});

beforeEach(async () => {
  await pool.query(
    `TRUNCATE garage_config, bay, calendar_day, technician_unavailability, app_user,
       staff_profile, customer_profile, vehicle, booking, audit_event, service_type`,
  );
  await pool.query(
    `INSERT INTO garage_config (time_zone, operating_days, opening_time, closing_time,
       horizon_days, deposit_percent, self_cancel_minutes, max_active_bookings,
       max_checkout_holds, no_show_grace_minutes)
     VALUES ('Europe/London', 'MON-FRI', '09:00', '12:00', 60, 10, 120, 2, 1, 30)`,
  );
  await pool.query('INSERT INTO bay (bay_number) VALUES (1)');
  await pool.query(
    `INSERT INTO app_user (id, email, role, status, email_verified_at) VALUES
       ($1, 't43-me@test.invalid', 'CUSTOMER', 'ACTIVE', now()),
       ($2, 't43-tech@test.invalid', 'TECHNICIAN', 'ACTIVE', now())`,
    [ME, TECH],
  );
  await pool.query(`INSERT INTO staff_profile (user_id, full_name) VALUES ($1, 'T43 Tech')`, [
    TECH,
  ]);
  await pool.query(
    `INSERT INTO service_type (id, name, duration_minutes, price_pence, is_active)
     VALUES ($1, 'Full service', 60, 6000, true)`,
    [SERVICE],
  );
  await pool.query(
    `INSERT INTO vehicle (id, owner_id, registration_number, make, model, manufacture_year, fuel_type)
     VALUES ($1, $2, 'T43 LK1', 'Ford', 'Focus', 2020, 'PETROL')`,
    [CAR, ME],
  );
});

/** The next weekday from tomorrow, inside the CFG-07 horizon. */
async function nextWeekday() {
  const { rows } = await pool.query(
    `SELECT to_char(d, 'YYYY-MM-DD') AS day
     FROM generate_series((now() AT TIME ZONE 'Europe/London')::date + 1,
                          (now() AT TIME ZONE 'Europe/London')::date + 7, interval '1 day') AS d
     WHERE EXTRACT(ISODOW FROM d) <= 5
     ORDER BY d LIMIT 1`,
  );
  return rows[0].day;
}

async function checkoutInput() {
  return { vehicleId: CAR, serviceId: SERVICE, day: await nextWeekday(), time: '09:00' };
}

/** Wait until some other connection is blocked by the one with this process ID. */
async function waitUntilBlockedBy(pid) {
  const deadline = Date.now() + 10_000;
  for (;;) {
    const { rowCount } = await pool.query(
      'SELECT pid FROM pg_stat_activity WHERE $1 = ANY(pg_blocking_pids(pid))',
      [pid],
    );
    if (rowCount > 0) return;
    assert.ok(Date.now() < deadline, 'nothing waited for the lock');
    await delay(20);
  }
}

async function state() {
  const vehicle = await pool.query('SELECT archived_at FROM vehicle WHERE id = $1', [CAR]);
  const active = await pool.query(
    `SELECT count(*)::int AS n FROM booking
     WHERE vehicle_id = $1 AND (status IN ('CONFIRMED', 'REASSIGNMENT_REQUIRED')
       OR (status = 'PENDING_PAYMENT' AND expires_at > now()))`,
    [CAR],
  );
  return { archived: vehicle.rows[0].archived_at !== null, activeBookings: active.rows[0].n };
}

test('BR-43: an archive in progress makes a checkout wait, then the checkout is refused', async () => {
  const input = await checkoutInput();
  const archiving = await pool.connect();
  let checkout;
  try {
    // The archive's own steps (vehicles/service.js), paused before commit.
    await archiving.query('BEGIN');
    await archiving.query('SELECT id FROM vehicle WHERE id = $1 FOR UPDATE', [CAR]);
    await archiving.query('UPDATE vehicle SET archived_at = now() WHERE id = $1', [CAR]);

    checkout = startCheckout(actor, input).then(
      () => 'held',
      (error) => error,
    );
    await waitUntilBlockedBy(archiving.processID);
    await archiving.query('COMMIT');
  } finally {
    archiving.release();
  }

  const outcome = await checkout;
  assert.ok(outcome instanceof ForbiddenError, `refused, not ${outcome}`);
  assert.deepEqual(await state(), { archived: true, activeBookings: 0 });
});

test('BR-43: a checkout in progress makes an archive wait, then the archive is refused (409)', async () => {
  const day = await nextWeekday();
  const booking = await pool.connect();
  let archive;
  try {
    // Booking creation's own steps (lockForBooking, then the hold), paused before commit.
    await booking.query('BEGIN');
    await booking.query('SELECT id FROM vehicle WHERE id = $1 FOR SHARE', [CAR]);
    await booking.query(
      `INSERT INTO booking (customer_id, vehicle_id, created_by, service_type_id,
         service_name_snapshot, duration_minutes_snapshot, price_pence_snapshot, deposit_pence,
         balance_pence, registration_snapshot, day, start_at, end_at, bay_number,
         technician_id, status, expires_at, balance_status)
       VALUES ($1, $2, $1, $3, 'Full service', 60, 6000, 600, 5400, 'T43LK1', $4::date,
         ($4::date + time '09:00') AT TIME ZONE 'Europe/London',
         ($4::date + time '10:00') AT TIME ZONE 'Europe/London',
         1, $5, 'PENDING_PAYMENT', now() + interval '5 minutes', 'AWAITING_DEPOSIT')`,
      [ME, CAR, SERVICE, day, TECH],
    );

    archive = archiveVehicle(ME, CAR).then(
      () => 'archived',
      (error) => error,
    );
    await waitUntilBlockedBy(booking.processID);
    await booking.query('COMMIT');
  } finally {
    booking.release();
  }

  const outcome = await archive;
  assert.ok(outcome instanceof ConflictError, `refused, not ${outcome}`);
  assert.deepEqual(await state(), { archived: false, activeBookings: 1 });
});

test('BR-43: checkout and archive at the same moment always give one consistent result', async () => {
  const input = await checkoutInput();

  // Many rounds, so a lucky ordering cannot hide a missing lock.
  for (let round = 0; round < 20; round += 1) {
    await pool.query('TRUNCATE booking, audit_event, calendar_day');
    await pool.query('UPDATE vehicle SET archived_at = NULL WHERE id = $1', [CAR]);

    const [checkout, archive] = await Promise.allSettled([
      startCheckout(actor, input),
      archiveVehicle(ME, CAR),
    ]);
    const now = await state();

    // Never both: an archived vehicle with an active booking breaks BR-43.
    assert.ok(!(now.archived && now.activeBookings > 0), `round ${round}: ${JSON.stringify(now)}`);
    if (now.archived) {
      assert.equal(archive.status, 'fulfilled', `round ${round}`);
      assert.ok(checkout.reason instanceof ForbiddenError, `round ${round}: ${checkout.reason}`);
      assert.equal(now.activeBookings, 0);
    } else {
      assert.equal(checkout.status, 'fulfilled', `round ${round}: ${checkout.reason}`);
      assert.ok(archive.reason instanceof ConflictError, `round ${round}: ${archive.reason}`);
      assert.equal(now.activeBookings, 1);
    }
  }
});
