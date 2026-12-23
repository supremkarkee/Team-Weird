// T-39, US-BK-02: the checkout hold (W-13) through the real app, signed in with
// tests/helpers/sign-in-as.js. As in booking-steps.test.js, every table is an empty temporary copy
// (search_path=pg_temp), so each test sees exactly the garage it sets up.
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { after, before, beforeEach, describe, test } from 'node:test';
import request from 'supertest';
import { signInAs } from '../../../../tests/helpers/sign-in-as.js';

const url = new URL(process.env.DATABASE_URL);
assert.equal(url.pathname, '/garage_test', 'Run against garage_test only');
url.searchParams.set('options', '-c search_path=pg_temp');

process.env.DATABASE_URL = url.toString();
process.env.APP_BASE_URL = 'http://app.localhost';
process.env.STAFF_BASE_URL = 'http://staff.localhost';
process.env.SESSION_SECRET ??= 'test-only-session-value';
process.env.NODE_ENV = 'development';
delete process.env.HOLD_SERVER_SECONDS; // the CFG-09 and CFG-10 defaults: 330 and 300
delete process.env.HOLD_TIMER_SECONDS;

const { pool } = await import('../../../shared/db.js');
const { createApp } = await import('../../../app.js');
const { AUTH_FIXTURES } = await import('../../../shared/auth-fixtures.js');

// Temporary tables live on one connection.
pool.options.max = 1;
pool.options.idleTimeoutMillis = 0;

const HOST = 'app.localhost';
const ME = AUTH_FIXTURES.CUSTOMER.id;
const OTHER = '00000000-0000-4000-8000-0000000000c2';
const TECH_A = '00000000-0000-4000-8000-0000000000c3';
const TECH_B = '00000000-0000-4000-8000-0000000000c4';
const BAY_A = 4321; // distinctive, so a leak would show in the page
const BAY_B = 4322;
const SERVICE = '11111111-1111-4111-8111-111111111111';
const MY_CAR = '33333333-3333-4333-8333-333333333333';
const THEIR_CAR = '44444444-4444-4444-8444-444444444444';
const ARCHIVED_CAR = '55555555-5555-4555-8555-555555555555';
const MY_OTHER_CAR = '66666666-6666-4666-8666-666666666666';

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
  'payment_transaction',
  'invoice',
  'session',
  'security_event',
  'audit_event',
];

before(async () => {
  const { rows } = await pool.query(
    `SELECT current_database() AS name, current_setting('search_path') AS path`,
  );
  assert.deepEqual(rows[0], { name: 'garage_test', path: 'pg_temp' });

  for (const table of TABLES) {
    await pool.query(`CREATE TEMP TABLE ${table} (LIKE public.${table} INCLUDING ALL)`);
  }
  await pool.query(`
    CREATE TEMP TABLE service_type (LIKE public.service_type INCLUDING DEFAULTS INCLUDING CONSTRAINTS);
    ALTER TABLE pg_temp.service_type ADD PRIMARY KEY (id);
  `);
});

after(() => pool.end());

beforeEach(async () => {
  await pool.query(`TRUNCATE ${[...TABLES, 'service_type'].map((t) => `pg_temp.${t}`).join(', ')}`);

  // Open Monday to Friday, 09:00–12:00: three start times for a 60-minute service.
  // Two bays and two technicians; CFG-13 = 2 active bookings, CFG-14 = 1 hold.
  await pool.query(
    `INSERT INTO garage_config (time_zone, operating_days, opening_time, closing_time,
       horizon_days, deposit_percent, self_cancel_minutes, max_active_bookings,
       max_checkout_holds, no_show_grace_minutes)
     VALUES ('Europe/London', 'MON-FRI', '09:00', '12:00', 60, 10, 120, 2, 1, 30)`,
  );
  await pool.query('INSERT INTO bay (bay_number) VALUES ($1), ($2)', [BAY_A, BAY_B]);
  await pool.query(
    `INSERT INTO app_user (id, email, role, status, email_verified_at) VALUES
       ($1, 'me@test.invalid', 'CUSTOMER', 'ACTIVE', now()),
       ($2, 'other@test.invalid', 'CUSTOMER', 'ACTIVE', now()),
       ($3, 'tech-a@test.invalid', 'TECHNICIAN', 'ACTIVE', now()),
       ($4, 'tech-b@test.invalid', 'TECHNICIAN', 'ACTIVE', now())`,
    [ME, OTHER, TECH_A, TECH_B],
  );
  await pool.query(
    `INSERT INTO staff_profile (user_id, full_name) VALUES ($1, 'Tech Alpha'), ($2, 'Tech Beta')`,
    [TECH_A, TECH_B],
  );
  await pool.query(
    `INSERT INTO service_type (id, name, duration_minutes, price_pence, is_active)
     VALUES ($1, 'Full service', 60, 6000, true)`,
    [SERVICE],
  );
  await pool.query(
    `INSERT INTO vehicle (id, owner_id, registration_number, make, model, manufacture_year,
       fuel_type, archived_at) VALUES
       ($1, $5, 'T39 MYC', 'Ford', 'Focus', 2020, 'PETROL', NULL),
       ($2, $6, 'T39 THR', 'Ford', 'Fiesta', 2019, 'PETROL', NULL),
       ($3, $5, NULL, 'Ford', 'Ka', 2010, 'PETROL', now()),
       ($4, $5, 'T39 TWO', 'Ford', 'Puma', 2021, 'PETROL', NULL)`,
    [MY_CAR, THEIR_CAR, ARCHIVED_CAR, MY_OTHER_CAR, ME, OTHER],
  );
});

function csrfFrom(html) {
  return html.match(/name="_csrf" value="([^"]+)"/)?.[1];
}

async function signedIn(app = createApp()) {
  const agent = request.agent(app);
  await signInAs(agent, AUTH_FIXTURES.CUSTOMER);
  const me = {
    get: (path) => agent.get(path).set('Host', HOST),
    post: (path, body) => agent.post(path).set('Host', HOST).type('form').send(body),
    /** A CSRF token from a page, as the browser would have it. */
    csrf: async () => csrfFrom((await me.get('/book').expect(200)).text),
  };
  me.token = await me.csrf(); // the synchroniser token stays the same for the session
  return me;
}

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

/** A booking at `time` London on `day`: CONFIRMED by default, or a hold expiring in `holdSeconds`. */
async function book({ customer, car, day, time, bay, technician, holdSeconds }) {
  const status = holdSeconds === undefined ? 'CONFIRMED' : 'PENDING_PAYMENT';
  const { rows } = await pool.query(
    `INSERT INTO booking (customer_id, vehicle_id, created_by, service_type_id,
       service_name_snapshot, duration_minutes_snapshot, price_pence_snapshot, deposit_pence,
       balance_pence, registration_snapshot, day, start_at, end_at, bay_number, technician_id,
       status, balance_status, expires_at)
     VALUES ($1, $2, $1, $3, 'Full service', 60, 6000, 600, 5400, 'T39 REG', $4,
       ($4::date + $5::time) AT TIME ZONE 'Europe/London',
       ($4::date + $5::time) AT TIME ZONE 'Europe/London' + interval '60 minutes',
       $6, $7, $8, $9,
       CASE WHEN $10::int IS NULL THEN NULL ELSE now() + make_interval(secs => $10::int) END)
     RETURNING id`,
    [
      customer,
      car,
      SERVICE,
      day,
      time,
      bay,
      technician,
      status,
      status === 'CONFIRMED' ? 'DEPOSIT_PAID' : 'AWAITING_DEPOSIT',
      holdSeconds ?? null,
    ],
  );
  return rows[0].id;
}

const choice = (day, time, extra = {}) => ({
  vehicleId: MY_CAR,
  serviceId: SERVICE,
  day,
  time,
  ...extra,
});

/** Start checkout as from W-12, with the session's CSRF token. */
function startCheckout(me, day, time, extra) {
  return me.post('/book/hold', { _csrf: me.token, ...choice(day, time, extra) });
}

async function myHolds() {
  const { rows } = await pool.query(
    `SELECT id, status, price_pence_snapshot, deposit_pence, balance_pence, bay_number,
            technician_id, registration_snapshot, expires_at,
            extract(epoch FROM expires_at - now())::int AS seconds_left
     FROM booking WHERE customer_id = $1 AND status IN ('PENDING_PAYMENT', 'EXPIRED')
     ORDER BY created_at`,
    [ME],
  );
  return rows;
}

/** The start-time buttons W-12 offers. */
function offeredTimes(html) {
  return [...html.matchAll(/name="time" value="(\d{2}:\d{2})"/g)].map((m) => m[1]);
}

describe('T-39 / US-BK-02: start checkout', () => {
  test('US-BK-02 AC1: a free slot is held (TR-01) and W-13 shows a 5:00 countdown', async () => {
    const { weekdays } = await windowDates();
    const me = await signedIn();

    const res = await startCheckout(me, weekdays[0], '09:00').expect(303);
    const [hold] = await myHolds();
    assert.equal(res.headers.location, `/book/hold/${hold.id}`);
    assert.equal(hold.status, 'PENDING_PAYMENT');
    assert.equal(hold.registration_snapshot, 'T39 MYC', 'BR-30 snapshot');
    // BR-14, CFG-09: expires 5 min 30 s from now by the database clock.
    assert.ok(hold.seconds_left > 320 && hold.seconds_left <= 330, `${hold.seconds_left}s`);
    assert.equal(hold.bay_number, BAY_A, 'BR-10: the lowest free bay');

    const { rows: audits } = await pool.query(
      `SELECT action, from_state, to_state, actor_user_id FROM audit_event WHERE entity_id = $1`,
      [hold.id],
    );
    assert.deepEqual(audits, [
      { action: 'BOOKING_HELD', from_state: null, to_state: 'PENDING_PAYMENT', actor_user_id: ME },
    ]);

    const page = await me.get(res.headers.location).expect(200);
    assert.equal(page.headers['cache-control'], 'no-store');
    const seconds = Number(page.text.match(/data-countdown-seconds="(\d+)"/)?.[1]);
    assert.ok(seconds > 290 && seconds <= 300, `CFG-10 countdown starts at 5:00, got ${seconds}s`);
    assert.match(page.text, /T39 MYC/);
    assert.match(page.text, /Full service/);
    assert.match(page.text, /£60\.00/);
    assert.match(page.text, /£6\.00/, 'deposit now: 10% (CFG-11)');
    assert.match(page.text, /£54\.00/, 'balance due on completion');
    assert.match(page.text, /src="\/static\/countdown\.js"/);
  });

  test('BR-09 [Sec]: W-13 shows no bay number or technician', async () => {
    const { weekdays } = await windowDates();
    const me = await signedIn();
    const res = await startCheckout(me, weekdays[0], '09:00').expect(303);
    const page = (await me.get(res.headers.location).expect(200)).text;
    // The CSRF token and the hold's ID are random hex, so either can contain a bay's digits.
    const html = page
      .replaceAll(csrfFrom(page), '')
      .replaceAll(res.headers.location.split('/').pop(), '');
    for (const secret of [
      String(BAY_A),
      String(BAY_B),
      TECH_A,
      TECH_B,
      'Tech Alpha',
      'Tech Beta',
    ]) {
      assert.equal(html.includes(secret), false, secret);
    }
  });

  test('US-BK-02 AC2: a slot taken first gives "slot just taken" and refreshed times', async () => {
    const { weekdays } = await windowDates();
    const me = await signedIn();
    const csrf = await me.csrf(); // the page was loaded while 09:00 was free...
    for (const [bay, technician] of [
      [BAY_A, TECH_A],
      [BAY_B, TECH_B],
    ]) {
      await book({
        customer: OTHER,
        car: THEIR_CAR,
        day: weekdays[0],
        time: '09:00',
        bay,
        technician,
      });
    }

    // ...then someone else took both bays.
    const res = await me
      .post('/book/hold', { _csrf: csrf, ...choice(weekdays[0], '09:00') })
      .expect(409);
    assert.match(res.text, /that slot was just taken/);
    assert.deepEqual(offeredTimes(res.text), ['10:00', '11:00']);
    assert.deepEqual(await myHolds(), []);
  });

  test('US-BK-02 AC3: Cancel releases the hold at once (BR-21, TR-03)', async () => {
    const { weekdays } = await windowDates();
    // One bay already used at 09:00, so my hold takes the last one.
    await book({
      customer: OTHER,
      car: THEIR_CAR,
      day: weekdays[0],
      time: '09:00',
      bay: BAY_A,
      technician: TECH_A,
    });
    const me = await signedIn();
    const step2 = `/book/date?vehicleId=${MY_CAR}&serviceId=${SERVICE}&day=${weekdays[0]}`;

    const held = await startCheckout(me, weekdays[0], '09:00').expect(303);
    assert.deepEqual(offeredTimes((await me.get(step2).expect(200)).text), ['10:00', '11:00']);

    const page = (await me.get(held.headers.location).expect(200)).text;
    const action = page.match(/<form method="post" action="([^"]+\/cancel)">/)?.[1];
    assert.ok(action, 'W-13 has a Cancel form');
    assert.match(page, />Back to start times</);
    assert.match(page, />Cancel</);

    const cancelled = await me.post(action, { _csrf: csrfFrom(page) }).expect(303);
    assert.equal(cancelled.headers.location, step2);

    const [hold] = await myHolds();
    assert.equal(hold.status, 'EXPIRED');
    assert.equal(hold.expires_at, null);
    const { rows: audits } = await pool.query(
      `SELECT action, from_state, to_state, reason FROM audit_event
       WHERE entity_id = $1 AND action = 'BOOKING_EXPIRED'`,
      [hold.id],
    );
    assert.deepEqual(audits, [
      {
        action: 'BOOKING_EXPIRED',
        from_state: 'PENDING_PAYMENT',
        to_state: 'EXPIRED',
        reason: 'ABANDONED',
      },
    ]);

    const back = (await me.get(step2).expect(200)).text;
    assert.match(back, /Your slot has been released/);
    assert.deepEqual(offeredTimes(back), ['09:00', '10:00', '11:00'], 'the slot is free again');
  });

  test('a second Cancel of the same hold gets a 409', async () => {
    const { weekdays } = await windowDates();
    const me = await signedIn();
    const held = await startCheckout(me, weekdays[0], '09:00').expect(303);
    const action = `${held.headers.location}/cancel`;
    await me.post(action, { _csrf: await me.csrf() }).expect(303);
    await me.post(action, { _csrf: await me.csrf() }).expect(409);
  });

  test('W-13 hold-expired state: once the timer has run out, no countdown and no Cancel', async () => {
    const { weekdays } = await windowDates();
    // 20 s left on the server is inside the 30 s grace, so the timer shows 0:00.
    const id = await book({
      customer: ME,
      car: MY_CAR,
      day: weekdays[0],
      time: '09:00',
      bay: BAY_A,
      technician: TECH_A,
      holdSeconds: 20,
    });
    const me = await signedIn();
    const html = (await me.get(`/book/hold/${id}`).expect(200)).text;
    assert.match(html, /Your checkout has ended/);
    assert.doesNotMatch(html, /data-countdown-seconds/);
    assert.doesNotMatch(html, /\/cancel"/);
  });
});

describe('T-39 / US-BK-02 AC4 [Sec]: checkout is refused', () => {
  test('US-BK-02 AC4 [Sec]: a second checkout while I hold a slot is refused (BR-08, CFG-14)', async () => {
    const { weekdays } = await windowDates();
    const me = await signedIn();
    await startCheckout(me, weekdays[0], '09:00').expect(303);
    const res = await startCheckout(me, weekdays[1], '10:00', { vehicleId: MY_OTHER_CAR }).expect(
      409,
    );
    assert.match(res.text, /already have a checkout in progress/);
    assert.equal((await myHolds()).length, 1);
  });

  test('US-BK-02 AC4 [Sec]: my vehicle with an overlapping booking is refused (BR-07)', async () => {
    const { weekdays } = await windowDates();
    await book({
      customer: ME,
      car: MY_CAR,
      day: weekdays[0],
      time: '10:00',
      bay: BAY_A,
      technician: TECH_A,
    });
    const me = await signedIn();
    const res = await startCheckout(me, weekdays[0], '10:00').expect(409);
    assert.match(res.text, /This vehicle already has a booking at that time/);
    assert.deepEqual(await myHolds(), []);
  });

  test('BR-07: the same vehicle at a time that does not overlap is allowed', async () => {
    const { weekdays } = await windowDates();
    await book({
      customer: ME,
      car: MY_CAR,
      day: weekdays[0],
      time: '10:00',
      bay: BAY_A,
      technician: TECH_A,
    });
    const me = await signedIn();
    await startCheckout(me, weekdays[0], '11:00').expect(303);
  });

  test('US-BK-02 AC4 [Sec]: a third active booking is refused (BR-08, CFG-13)', async () => {
    const { weekdays } = await windowDates();
    await book({
      customer: ME,
      car: MY_CAR,
      day: weekdays[0],
      time: '09:00',
      bay: BAY_A,
      technician: TECH_A,
    });
    await book({
      customer: ME,
      car: MY_OTHER_CAR,
      day: weekdays[1],
      time: '09:00',
      bay: BAY_A,
      technician: TECH_A,
    });
    const me = await signedIn();
    const res = await startCheckout(me, weekdays[2], '09:00').expect(409);
    assert.match(res.text, /the most active bookings allowed/);
  });

  test('BR-04: a hold that has already lapsed does not count against me', async () => {
    const { weekdays } = await windowDates();
    await book({
      customer: ME,
      car: MY_CAR,
      day: weekdays[0],
      time: '09:00',
      bay: BAY_A,
      technician: TECH_A,
      holdSeconds: -60,
    });
    const me = await signedIn();
    await startCheckout(me, weekdays[1], '09:00').expect(303);
  });

  test("US-BK-02 / SEC1 [Sec]: someone else's or an archived vehicle gets a 403", async () => {
    const { weekdays } = await windowDates();
    const me = await signedIn();
    await startCheckout(me, weekdays[0], '09:00', { vehicleId: THEIR_CAR }).expect(403);
    await startCheckout(me, weekdays[0], '09:00', { vehicleId: ARCHIVED_CAR }).expect(403);
    const { rows } = await pool.query('SELECT count(*)::int AS n FROM booking');
    assert.equal(rows[0].n, 0);
  });

  test('BR-01, BR-02: a time that is not a start time, or a weekend, gets a 400', async () => {
    const { weekdays, weekend } = await windowDates();
    const me = await signedIn();
    const odd = await startCheckout(me, weekdays[0], '09:30').expect(400);
    assert.match(odd.text, /That time is not available/);
    await startCheckout(me, weekend, '09:00').expect(400);
    assert.deepEqual(await myHolds(), []);
  });

  test('US-BK-03 AC4 [Sec] / BR-13: a price, bay or technician in the form is ignored', async () => {
    const { weekdays } = await windowDates();
    const me = await signedIn();
    await startCheckout(me, weekdays[0], '09:00', {
      pricePence: '1',
      depositPence: '1',
      bayNumber: String(BAY_B),
      technicianId: TECH_B,
      customerId: OTHER,
    }).expect(303);
    const [hold] = await myHolds();
    assert.equal(hold.price_pence_snapshot, 6000);
    assert.equal(hold.deposit_pence, 600);
    assert.equal(hold.balance_pence, 5400);
    assert.equal(hold.bay_number, BAY_A);
  });
});

describe('T-39 / W-13: access', () => {
  test("US-BK-02 [Sec]: another customer's hold gets a 403 and a security event", async () => {
    const { weekdays } = await windowDates();
    const theirs = await book({
      customer: OTHER,
      car: THEIR_CAR,
      day: weekdays[0],
      time: '09:00',
      bay: BAY_A,
      technician: TECH_A,
      holdSeconds: 300,
    });
    const me = await signedIn();

    await me.get(`/book/hold/${theirs}`).expect(403);
    await me.post(`/book/hold/${theirs}/cancel`, { _csrf: await me.csrf() }).expect(403);
    await me.get(`/book/hold/${randomUUID()}`).expect(403);
    await me.get('/book/hold/not-a-uuid').expect(403);

    const { rows } = await pool.query(`SELECT status FROM booking WHERE id = $1`, [theirs]);
    assert.equal(rows[0].status, 'PENDING_PAYMENT', 'their hold is untouched');
    const { rows: events } = await pool.query(
      `SELECT count(*)::int AS n FROM security_event WHERE event_type = 'ACCESS_DENIED' AND user_id = $1`,
      [ME],
    );
    assert.equal(events[0].n, 4);
  });

  test('NFR-SEC-08 [Sec]: starting or leaving checkout without the CSRF token is refused', async () => {
    const { weekdays } = await windowDates();
    const me = await signedIn();
    await me.post('/book/hold', choice(weekdays[0], '09:00')).expect(403);
    assert.deepEqual(await myHolds(), []);

    const held = await startCheckout(me, weekdays[0], '09:00').expect(303);
    await me.post(`${held.headers.location}/cancel`, {}).expect(403);
    assert.equal((await myHolds())[0].status, 'PENDING_PAYMENT');
  });

  test('AD-10: the 11th checkout start in an hour gets a 429 and a security event', async () => {
    const { weekdays } = await windowDates();
    const me = await signedIn(createApp()); // its own app, so its own limiter
    const csrf = await me.csrf();
    for (let i = 0; i < 10; i += 1) {
      const res = await me.post('/book/hold', { _csrf: csrf, ...choice(weekdays[0], '09:00') });
      assert.notEqual(res.status, 429, `request ${i + 1}`);
    }
    await me.post('/book/hold', { _csrf: csrf, ...choice(weekdays[0], '09:00') }).expect(429);
    const { rows } = await pool.query(
      `SELECT count(*)::int AS n FROM security_event WHERE event_type = 'RATE_LIMITED' AND user_id = $1`,
      [ME],
    );
    assert.equal(rows[0].n, 1);
  });

  test('NFR-SEC-01 [Sec]: checkout needs a signed-in customer on the customer portal', async () => {
    const { weekdays } = await windowDates();
    const app = createApp();
    const visitor = await request(app)
      .post('/book/hold')
      .set('Host', HOST)
      .type('form')
      .send(choice(weekdays[0], '09:00'));
    assert.notEqual(visitor.status, 303);
    const staffPortal = await request(app)
      .get(`/book/hold/${randomUUID()}`)
      .set('Host', 'staff.localhost');
    assert.notEqual(staffPortal.status, 200);
    assert.deepEqual(await myHolds(), []);
  });
});
