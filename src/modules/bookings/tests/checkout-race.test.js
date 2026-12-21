// T-39, US-BK-02 AC4 [Sec], BR-08: two checkouts from one account at the same moment.
// They pick different dates, so the BR-12 day locks do not meet; only the account lock
// stops both passing the one-hold cap (CFG-14).
//
// Concurrency needs real connections, and temporary tables live on one, so this file
// copies the tables it needs into a schema of its own and drops it afterwards. Nothing
// reaches the public tables, and other test files are not affected.
import assert from 'node:assert/strict';
import { after, before, beforeEach, test } from 'node:test';
import pg from 'pg';

const url = new URL(process.env.DATABASE_URL);
assert.equal(url.pathname, '/garage_test', 'Run against garage_test only');
const SCHEMA = `t39_race_${process.pid}`;

const TABLES = [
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
];

const setup = new pg.Client({ connectionString: url.toString() });
await setup.connect();
await setup.query(`CREATE SCHEMA ${SCHEMA}`);
for (const table of TABLES) {
  await setup.query(`CREATE TABLE ${SCHEMA}.${table} (LIKE public.${table} INCLUDING ALL)`);
}
await setup.query(`
  CREATE TABLE ${SCHEMA}.service_type (LIKE public.service_type INCLUDING DEFAULTS INCLUDING CONSTRAINTS);
  ALTER TABLE ${SCHEMA}.service_type ADD PRIMARY KEY (id);
`);

url.searchParams.set('options', `-c search_path=${SCHEMA}`);
process.env.DATABASE_URL = url.toString();
process.env.APP_BASE_URL ??= 'http://app.localhost';
process.env.STAFF_BASE_URL ??= 'http://staff.localhost';
process.env.SESSION_SECRET ??= 'test-only-session-value';

const { pool } = await import('../../../shared/db.js');
const { startCheckout, CheckoutRefusedError } = await import('../service.js');

const ME = '00000000-0000-4000-8000-0000000039a1';
const TECH = '00000000-0000-4000-8000-0000000039a2';
const SERVICE = '11111111-1111-4111-8111-1111111139a3';
const CAR = '33333333-3333-4333-8333-3333333339a4';
const OTHER_CAR = '33333333-3333-4333-8333-3333333339a5';
const actor = Object.freeze({ id: ME, role: 'CUSTOMER' });

before(async () => {
  const { rows } = await pool.query(`SELECT current_setting('search_path') AS path`);
  assert.equal(rows[0].path, SCHEMA);
});

after(async () => {
  await pool.end();
  await setup.query(`DROP SCHEMA ${SCHEMA} CASCADE`);
  await setup.end();
});

beforeEach(async () => {
  await pool.query(`TRUNCATE ${[...TABLES, 'service_type'].join(', ')}`);
  await pool.query(
    `INSERT INTO garage_config (time_zone, operating_days, opening_time, closing_time,
       horizon_days, deposit_percent, self_cancel_minutes, max_active_bookings,
       max_checkout_holds, no_show_grace_minutes)
     VALUES ('Europe/London', 'MON-FRI', '09:00', '12:00', 60, 10, 120, 2, 1, 30)`,
  );
  await pool.query('INSERT INTO bay (bay_number) VALUES (1), (2)');
  await pool.query(
    `INSERT INTO app_user (id, email, role, status, email_verified_at) VALUES
       ($1, 'race-me@test.invalid', 'CUSTOMER', 'ACTIVE', now()),
       ($2, 'race-tech@test.invalid', 'TECHNICIAN', 'ACTIVE', now())`,
    [ME, TECH],
  );
  await pool.query(`INSERT INTO staff_profile (user_id, full_name) VALUES ($1, 'Race Tech')`, [
    TECH,
  ]);
  await pool.query(
    `INSERT INTO service_type (id, name, duration_minutes, price_pence, is_active)
     VALUES ($1, 'Full service', 60, 6000, true)`,
    [SERVICE],
  );
  await pool.query(
    `INSERT INTO vehicle (id, owner_id, registration_number, make, model, manufacture_year, fuel_type)
     VALUES ($1, $3, 'T39 RC1', 'Ford', 'Focus', 2020, 'PETROL'),
            ($2, $3, 'T39 RC2', 'Ford', 'Puma', 2021, 'PETROL')`,
    [CAR, OTHER_CAR, ME],
  );
});

async function twoWeekdays() {
  const { rows } = await pool.query(
    `SELECT to_char(d, 'YYYY-MM-DD') AS day
     FROM generate_series((now() AT TIME ZONE 'Europe/London')::date + 1,
                          (now() AT TIME ZONE 'Europe/London')::date + 14, interval '1 day') AS d
     WHERE EXTRACT(ISODOW FROM d) <= 5
     ORDER BY d LIMIT 2`,
  );
  return rows.map((r) => r.day);
}

test('US-BK-02 AC4 [Sec]: two checkouts at once for different dates give one hold (BR-08)', async () => {
  const [first, second] = await twoWeekdays();

  // Several rounds, so a lucky ordering cannot hide a missing lock.
  for (let round = 0; round < 8; round += 1) {
    await pool.query('TRUNCATE booking, audit_event, calendar_day');
    const results = await Promise.allSettled([
      startCheckout(actor, { vehicleId: CAR, serviceId: SERVICE, day: first, time: '09:00' }),
      startCheckout(actor, {
        vehicleId: OTHER_CAR,
        serviceId: SERVICE,
        day: second,
        time: '10:00',
      }),
    ]);

    const held = results.filter((r) => r.status === 'fulfilled');
    const refused = results.filter((r) => r.status === 'rejected');
    assert.equal(held.length, 1, `round ${round}: exactly one hold`);
    assert.ok(refused[0].reason instanceof CheckoutRefusedError, String(refused[0].reason));
    assert.equal(refused[0].reason.reason, 'open_hold');

    const { rows } = await pool.query(
      `SELECT count(*)::int AS n FROM booking WHERE status = 'PENDING_PAYMENT'`,
    );
    assert.equal(rows[0].n, 1, `round ${round}: one row in the database`);
  }
});
