// T-25, US-BK-01: booking steps 1 and 2 (W-11, W-12) through the real app, signed in
// with the development stub. Every table the steps read is an empty temporary copy
// (search_path=pg_temp), so the garage, bays, technicians and bookings are exactly
// what each test sets up. Nothing reaches the real tables.
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { after, before, beforeEach, describe, test } from 'node:test';
import request from 'supertest';

const url = new URL(process.env.DATABASE_URL);
assert.equal(url.pathname, '/garage_test', 'Run against garage_test only');
url.searchParams.set('options', '-c search_path=pg_temp');

process.env.DATABASE_URL = url.toString();
process.env.APP_BASE_URL = 'http://app.localhost';
process.env.STAFF_BASE_URL = 'http://staff.localhost';
process.env.SESSION_SECRET ??= 'test-only-session-value';
process.env.NODE_ENV = 'development';
process.env.DEV_SIGN_IN_ENABLED = 'true';

const { pool } = await import('../../../shared/db.js');
const { createApp } = await import('../../../app.js');
const { AUTH_FIXTURES } = await import('../../../shared/auth-fixtures.js');

// Temporary tables live on one connection.
pool.options.max = 1;
pool.options.idleTimeoutMillis = 0;

const HOST = 'app.localhost';
const ME = AUTH_FIXTURES.CUSTOMER.id;
const OTHER = '00000000-0000-4000-8000-0000000000c2';
const TECHNICIAN = '00000000-0000-4000-8000-0000000000c3';
const BAY = 4321; // distinctive, so a leak would show in the page
const SERVICE = '11111111-1111-4111-8111-111111111111';
const OFF_SERVICE = '22222222-2222-4222-8222-222222222222';
const MY_CAR = '33333333-3333-4333-8333-333333333333';
const THEIR_CAR = '44444444-4444-4444-8444-444444444444';
const ARCHIVED_CAR = '55555555-5555-4555-8555-555555555555';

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
  'session',
  'security_event',
];

before(async () => {
  const { rows } = await pool.query(
    `SELECT current_database() AS name, current_setting('search_path') AS path`,
  );
  assert.deepEqual(rows[0], { name: 'garage_test', path: 'pg_temp' });

  for (const table of TABLES) {
    await pool.query(`CREATE TEMP TABLE ${table} (LIKE public.${table} INCLUDING ALL)`);
  }
  // As in the garage tests: service_type takes its keys separately.
  await pool.query(`
    CREATE TEMP TABLE service_type (LIKE public.service_type INCLUDING DEFAULTS INCLUDING CONSTRAINTS);
    ALTER TABLE pg_temp.service_type ADD PRIMARY KEY (id);
  `);
});

after(() => pool.end());

beforeEach(async () => {
  await pool.query(`TRUNCATE ${[...TABLES, 'service_type'].map((t) => `pg_temp.${t}`).join(', ')}`);

  // Open Monday to Friday, 09:00–12:00: three start times for a 60-minute service.
  await pool.query(
    `INSERT INTO garage_config (time_zone, operating_days, opening_time, closing_time,
       horizon_days, deposit_percent, self_cancel_minutes, max_active_bookings,
       max_checkout_holds, no_show_grace_minutes)
     VALUES ('Europe/London', 'MON-FRI', '09:00', '12:00', 60, 10, 120, 2, 1, 30)`,
  );
  await pool.query('INSERT INTO bay (bay_number) VALUES ($1)', [BAY]);
  await pool.query(
    `INSERT INTO app_user (id, email, role, status, email_verified_at) VALUES
       ($1, 'me@test.invalid', 'CUSTOMER', 'ACTIVE', now()),
       ($2, 'other@test.invalid', 'CUSTOMER', 'ACTIVE', now()),
       ($3, 'tech@test.invalid', 'TECHNICIAN', 'ACTIVE', now())`,
    [ME, OTHER, TECHNICIAN],
  );
  await pool.query(`INSERT INTO staff_profile (user_id, full_name) VALUES ($1, 'Test Tech')`, [
    TECHNICIAN,
  ]);
  await pool.query(
    `INSERT INTO service_type (id, name, duration_minutes, price_pence, is_active) VALUES
       ($1, 'Full service', 60, 6000, true),
       ($2, 'Retired service', 60, 5000, false)`,
    [SERVICE, OFF_SERVICE],
  );
  await pool.query(
    `INSERT INTO vehicle (id, owner_id, registration_number, make, model, manufacture_year,
       fuel_type, archived_at) VALUES
       ($1, $4, 'T25 MYC', 'Ford', 'Focus', 2020, 'PETROL', NULL),
       ($2, $5, 'T25 THR', 'Ford', 'Fiesta', 2019, 'PETROL', NULL),
       ($3, $4, NULL, 'Ford', 'Ka', 2010, 'PETROL', now())`,
    [MY_CAR, THEIR_CAR, ARCHIVED_CAR, ME, OTHER],
  );
});

function csrfFrom(html) {
  return html.match(/name="_csrf" value="([^"]+)"/)?.[1];
}

async function signedIn(app = createApp()) {
  const agent = request.agent(app);
  const form = await agent.get('/__dev/sign-in').set('Host', HOST).expect(200);
  await agent
    .post('/__dev/sign-in')
    .set('Host', HOST)
    .type('form')
    .send({ _csrf: csrfFrom(form.text), role: 'CUSTOMER' })
    .expect(302);
  return {
    get: (path) => agent.get(path).set('Host', HOST),
  };
}

const step2 = (extra = '') => `/book/date?vehicleId=${MY_CAR}&serviceId=${SERVICE}${extra}`;

/** The next weekday dates in the window, and the first weekend date, by the database clock. */
async function windowDates() {
  const { rows } = await pool.query(
    `SELECT to_char(d, 'YYYY-MM-DD') AS day, EXTRACT(ISODOW FROM d)::int AS dow
     FROM generate_series((now() AT TIME ZONE 'Europe/London')::date + 1,
                          (now() AT TIME ZONE 'Europe/London')::date + 14, interval '1 day') AS d`,
  );
  return {
    weekdays: rows.filter((r) => r.dow <= 5).map((r) => r.day),
    weekend: rows.find((r) => r.dow >= 6).day,
  };
}

/** A confirmed 60-minute booking at `time` London on `day`. */
async function book(day, time) {
  await pool.query(
    `INSERT INTO booking (customer_id, vehicle_id, created_by, service_type_id,
       service_name_snapshot, duration_minutes_snapshot, price_pence_snapshot, deposit_pence,
       balance_pence, registration_snapshot, day, start_at, end_at, bay_number, technician_id,
       status, balance_status)
     VALUES ($1, $2, $1, $3, 'Full service', 60, 6000, 600, 5400, 'T25 THR', $4,
       ($4::date + $5::time) AT TIME ZONE 'Europe/London',
       ($4::date + $5::time) AT TIME ZONE 'Europe/London' + interval '60 minutes',
       $6, $7, 'CONFIRMED', 'DEPOSIT_PAID')`,
    [OTHER, THEIR_CAR, SERVICE, day, time, BAY, TECHNICIAN],
  );
}

/** The calendar entry for `day`: 'link', 'unavailable' or undefined if absent. */
function calendarState(html, day) {
  if (html.includes(`day=${day}"`)) return 'link';
  const label = new Intl.DateTimeFormat('en-GB', {
    weekday: 'short',
    day: 'numeric',
    month: 'short',
    timeZone: 'UTC',
  }).format(new Date(`${day}T00:00:00Z`));
  return html.includes(`${label} (unavailable)`) ? 'unavailable' : undefined;
}

describe('T-25 / W-11: Book, step 1', () => {
  test('W-11 shows my own vehicles and the active services with price and duration', async () => {
    const me = await signedIn();
    const html = (await me.get('/book').expect(200)).text;
    assert.match(html, /T25 MYC/);
    assert.doesNotMatch(html, /T25 THR/, "someone else's vehicle");
    assert.doesNotMatch(html, /Ford Ka/, 'an archived vehicle');
    assert.match(html, /Full service: £60\.00, 1 hour/);
    assert.doesNotMatch(html, /Retired service/);
    assert.match(html, /<form method="get" action="\/book\/date">/);
  });

  test('US-BK-01 AC2: going back from step 2 keeps the choices but never the date', async () => {
    const me = await signedIn();
    const { weekdays } = await windowDates();
    const step2Page = (await me.get(step2(`&day=${weekdays[0]}`)).expect(200)).text;
    const change = step2Page.match(/href="(\/book\?[^"]+)">Change vehicle or service/)?.[1];
    assert.ok(change, 'a link back to step 1');
    const back = change.replace(/&amp;/g, '&');
    assert.doesNotMatch(back, /day=/);

    // Step 1 then has the previous service preselected, and its form carries no date,
    // so submitting a different service reaches step 2 with nothing chosen.
    const step1 = (await me.get(back).expect(200)).text;
    assert.match(step1, new RegExp(`value="${SERVICE}"\\s+checked`));
    assert.doesNotMatch(step1, /name="day"/);
  });

  test('a customer with no vehicles is sent to add one', async () => {
    await pool.query('DELETE FROM vehicle WHERE owner_id = $1', [ME]);
    const me = await signedIn();
    const html = (await me.get('/book').expect(200)).text;
    assert.match(html, /href="\/vehicles\/new"/);
    assert.doesNotMatch(html, /action="\/book\/date"/);
  });
});

describe('T-25 / W-12: Book, step 2', () => {
  test('US-BK-01 AC1: weekends, closed days and full days are greyed out', async () => {
    const { weekdays, weekend } = await windowDates();
    const [full, closed, open] = weekdays;
    for (const time of ['09:00', '10:00', '11:00']) await book(full, time);
    await pool.query(
      `INSERT INTO calendar_day (day, is_closed, closure_reason) VALUES ($1, true, 'Test')`,
      [closed],
    );

    const me = await signedIn();
    const html = (await me.get(step2()).expect(200)).text;
    assert.equal(calendarState(html, weekend), 'unavailable', 'weekend');
    assert.equal(calendarState(html, full), 'unavailable', 'full day');
    assert.equal(calendarState(html, closed), 'unavailable', 'closed day');
    assert.equal(calendarState(html, open), 'link', 'open day');
  });

  test('choosing a date shows its free start times as buttons for the next step', async () => {
    const { weekdays } = await windowDates();
    await book(weekdays[0], '10:00');
    const me = await signedIn();
    const html = (await me.get(step2(`&day=${weekdays[0]}`)).expect(200)).text;
    const form = html.match(/<form method="post" action="\/book\/hold">[\s\S]*?<\/form>/)?.[0];
    assert.ok(form, 'the start-time form');
    assert.match(form, /name="_csrf" value="[^"]+"/);
    assert.match(form, /value="09:00"/);
    assert.doesNotMatch(form, /value="10:00"/, 'the booked hour');
    assert.match(form, /value="11:00"/);
  });

  test('a date that is not available shows a message and no times', async () => {
    const { weekend } = await windowDates();
    const me = await signedIn();
    const html = (await me.get(step2(`&day=${weekend}`)).expect(200)).text;
    assert.match(html, /That date is not available/);
    assert.doesNotMatch(html, /action="\/book\/hold"/);
  });

  test('US-BK-01 AC3 [Sec] / BR-09: the page holds no bay numbers or technician data', async () => {
    const { weekdays } = await windowDates();
    await book(weekdays[0], '10:00');
    const me = await signedIn();
    const html = (await me.get(step2(`&day=${weekdays[0]}`)).expect(200)).text;
    assert.equal(html.includes(String(BAY)), false, 'bay number');
    assert.equal(html.includes(TECHNICIAN), false, 'technician ID');
    assert.doesNotMatch(html, /Test Tech|bay/i);
    assert.equal(html.includes(OTHER), false, "another customer's ID");
  });

  test("someone else's or an archived vehicle gets a 403", async () => {
    const me = await signedIn();
    await me.get(`/book/date?vehicleId=${THEIR_CAR}&serviceId=${SERVICE}`).expect(403);
    await me.get(`/book/date?vehicleId=${ARCHIVED_CAR}&serviceId=${SERVICE}`).expect(403);
  });

  test('an unknown or switched-off service gets a 404', async () => {
    const me = await signedIn();
    await me.get(`/book/date?vehicleId=${MY_CAR}&serviceId=${randomUUID()}`).expect(404);
    await me.get(`/book/date?vehicleId=${MY_CAR}&serviceId=${OFF_SERVICE}`).expect(404);
  });

  test('a malformed request goes back to step 1 with a 400', async () => {
    const me = await signedIn();
    const html = (await me.get('/book/date?vehicleId=nope&serviceId=1 OR 1=1').expect(400)).text;
    assert.match(html, /Step 1 of 2/);
    assert.match(html, /Choose a vehicle/);
  });

  test('AD-10: the 61st availability request in a minute gets a 429 and a security event', async () => {
    const me = await signedIn(createApp()); // its own app, so its own limiter
    for (let i = 0; i < 60; i += 1) await me.get(step2()).expect(200);
    await me.get(step2()).expect(429);
    const { rows } = await pool.query(
      `SELECT count(*)::int AS n FROM security_event WHERE event_type = 'RATE_LIMITED' AND user_id = $1`,
      [ME],
    );
    assert.equal(rows[0].n, 1);
  });

  test('NFR-SEC-01: the booking steps need a signed-in customer', async () => {
    const app = createApp();
    const visitor = await request(app).get('/book').set('Host', HOST);
    assert.notEqual(visitor.status, 200);
    const staffPortal = await request(app).get('/book').set('Host', 'staff.localhost');
    assert.notEqual(staffPortal.status, 200);
  });

  test('US-PUB-02 AC1: a signed-out visitor is sent to sign in, then back to booking', async () => {
    const res = await request(createApp()).get('/book').set('Host', HOST).expect(302);
    assert.equal(res.headers.location, '/login?next=%2Fbook');
  });
});