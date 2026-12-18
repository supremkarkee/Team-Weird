// T-23.1, US-BK-17: POST /settings using isolated PostgreSQL tables.

import assert from 'node:assert/strict';
import { after, before, beforeEach, test } from 'node:test';
import request from 'supertest';

// Refuse execution outside the dedicated test database.
const url = new URL(process.env.DATABASE_URL);

assert.equal(url.pathname, '/garage_test', 'Run against garage_test only');

// Restrict application queries to temporary PostgreSQL tables.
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

// Temporary tables belong to one PostgreSQL connection.
// Queue parallel page reads through the same connection.
pool.options.max = 1;
pool.options.idleTimeoutMillis = 0;

const app = createApp();
const host = 'staff.localhost';

// Valid proposed configuration used by the integration tests.
const schedule = {
  operatingWeekdays: ['1', '2', '3', '4', '5', '6', '7'],
  openingTime: '09:00',
  closingTime: '18:00',
};

// Create isolated tables using the existing database structure.
before(async () => {
  const { rows } = await pool.query(`
    SELECT
      current_database() AS name,
      current_setting('search_path') AS path
  `);

  assert.deepEqual(rows[0], {
    name: 'garage_test',
    path: 'pg_temp',
  });

  await pool.query(`
    CREATE TEMP TABLE garage_config
      (LIKE public.garage_config INCLUDING ALL);

    CREATE TEMP TABLE calendar_day
      (LIKE public.calendar_day INCLUDING ALL);

    CREATE TEMP TABLE bay
      (LIKE public.bay INCLUDING ALL);

    CREATE TEMP TABLE service_type
      (LIKE public.service_type INCLUDING ALL);

    CREATE TEMP TABLE audit_event
      (LIKE public.audit_event INCLUDING ALL);

    CREATE TEMP TABLE app_user
      (LIKE public.app_user INCLUDING ALL);

    CREATE TEMP TABLE session
      (LIKE public.session INCLUDING ALL);

    CREATE TEMP TABLE security_event
      (LIKE public.security_event INCLUDING ALL);

    CREATE TEMP TABLE booking AS
      SELECT status, start_at, end_at, expires_at
      FROM public.booking WITH NO DATA;

    INSERT INTO bay (bay_number)
    VALUES (1);
  `);
});

// Restore predictable fictional test data before every test.
beforeEach(async () => {
  // Isolate PostgreSQL-backed sessions between HTTP tests.
  await pool.query(`
    TRUNCATE pg_temp.session, pg_temp.app_user
  `);

  // Provide active fictional identities for authenticated sessions.
  for (const role of ['GARAGE_ADMIN', 'TECHNICIAN']) {
    const fixture = AUTH_FIXTURES[role];

    await pool.query(
      `INSERT INTO pg_temp.app_user (
         id,
         email,
         role,
         status,
         email_verified_at
       )
       VALUES ($1, $2, $3, 'ACTIVE', now())`,
      [fixture.id, `${role.toLowerCase()}@garage-test.example`, fixture.role],
    );
  }
  await pool.query(`
    TRUNCATE
      pg_temp.garage_config,
      pg_temp.calendar_day,
      pg_temp.booking,
      pg_temp.audit_event,
      pg_temp.security_event;

    INSERT INTO garage_config (
      time_zone,
      operating_days,
      opening_time,
      closing_time,
      horizon_days,
      deposit_percent,
      self_cancel_minutes,
      max_active_bookings,
      max_checkout_holds,
      no_show_grace_minutes
    )
    VALUES (
      'Europe/London',
      'MON-SUN',
      '09:00',
      '17:00',
      60,
      10,
      120,
      2,
      1,
      30
    );
  `);
});

// Closing the connection removes the temporary tables.
after(async () => {
  await pool.end();
});

// Extract the synchroniser token from a rendered form.
function token(html) {
  const match = html.match(/name="_csrf"\s+value="([^"]+)"/);

  assert.ok(match, 'Expected a CSRF token');

  return match[1];
}

// Authenticate using the existing development sign-in mechanism.
async function signIn(role = 'GARAGE_ADMIN') {
  const agent = request.agent(app);
  const path = '/__dev/sign-in';

  const form = await agent.get(path).set('Host', host).expect(200);

  await agent
    .post(path)
    .set('Host', host)
    .type('form')
    .send({
      role,
      _csrf: token(form.text),
    })
    .expect(302);

  // Authentication regenerates the session.
  // Retrieve a fresh CSRF token before submitting the schedule.
  const page = role === 'GARAGE_ADMIN' ? '/settings' : path;

  const current = await agent.get(page).set('Host', host).expect(200);

  const csrf = token(current.text);

  return {
    get: () => agent.get('/settings').set('Host', host),

    post: (changes = {}) =>
      agent
        .post('/settings')
        .set('Host', host)
        .type('form')
        .send({
          ...schedule,
          _csrf: csrf,
          ...changes,
        }),
  };
}

// Verify that rejected submissions leave the stored schedule unchanged.
async function unchanged() {
  const { rows } = await pool.query(`
    SELECT
      operating_days,
      to_char(opening_time, 'HH24:MI') AS opens,
      to_char(closing_time, 'HH24:MI') AS closes,
      updated_by,
      (SELECT count(*)::int FROM audit_event) AS events
    FROM garage_config
  `);

  assert.deepEqual(rows, [
    {
      operating_days: 'MON-SUN',
      opens: '09:00',
      closes: '17:00',
      updated_by: null,
      events: 0,
    },
  ]);
}

// Test 1: Successful administrator submission and audit creation.
test('US-BK-17: admin saves hours, receives one notification and creates one audit event', async () => {
  const admin = await signIn();

  await admin.post().expect(303).expect('Location', '/settings');

  const page = await admin.get().expect(200);

  assert.match(page.text, /Operating hours saved\./);

  assert.match(page.text, /<dt>Closing time<\/dt>\s*<dd>18:00<\/dd>/);

  // Flash messages must only appear once.
  const refreshed = await admin.get().expect(200);

  assert.doesNotMatch(refreshed.text, /Operating hours saved\./);

  const { rows } = await pool.query('SELECT * FROM audit_event');

  assert.equal(rows.length, 1);

  assert.equal(rows[0].action, 'CONFIG_CHANGED');
  assert.equal(rows[0].entity_type, 'GARAGE_CONFIG');

  assert.equal(rows[0].actor_user_id, AUTH_FIXTURES.GARAGE_ADMIN.id);

  assert.equal(rows[0].actor_role_snapshot, 'GARAGE_ADMIN');

  assert.ok(rows[0].request_id);

  assert.deepEqual(rows[0].details, {
    closingTime: {
      from: '17:00',
      to: '18:00',
    },
  });
});

// Test 2: Repeated submissions must not create duplicate audit events.
test('US-BK-17: unchanged hours create no audit event', async () => {
  const admin = await signIn();

  await admin.post({ closingTime: '17:00' }).expect(303);

  const page = await admin.get().expect(200);

  assert.match(page.text, /No changes were needed\./);

  await unchanged();
});

// Test 3: Role-based access control must apply to POST requests.
test('US-BK-17: technician with a valid token cannot save', async () => {
  const technician = await signIn('TECHNICIAN');

  await technician.post().expect(403);

  await unchanged();
});

// Test 4: Missing CSRF protection must prevent the operation.
test('NFR-SEC-08: missing CSRF token prevents saving', async () => {
  const admin = await signIn();

  await admin.post({ _csrf: undefined }).expect(403);

  await unchanged();
});

// Test 5: Invalid closing time must produce a field-specific error.
test('EC-30: invalid closing time returns a field error', async () => {
  const admin = await signIn();

  const page = await admin.post({ closingTime: '08:00' }).expect(400);

  assert.match(page.text, /Closing time must be at least one hour after opening time/);

  await unchanged();
});

// Test 6: BR-31 protects existing active bookings.
test('BR-31: a confirmed booking prevents shortening the day', async () => {
  const admin = await signIn();

  // Create a fictional booking tomorrow between 16:00 and 17:00.
  await pool.query(`
    INSERT INTO booking (
      status,
      start_at,
      end_at
    )
    SELECT
      'CONFIRMED',
      (day + time '16:00') AT TIME ZONE 'Europe/London',
      (day + time '17:00') AT TIME ZONE 'Europe/London'
    FROM (
      SELECT
        (now() AT TIME ZONE 'Europe/London')::date + 1 AS day
    ) AS tomorrow
  `);

  // Closing at 16:00 would invalidate the existing booking.
  const page = await admin.post({ closingTime: '16:00' }).expect(409);

  assert.match(page.text, /Schedule not saved/);

  await unchanged();
});

// Test 7: Audit failure must roll back the configuration update.
test('US-BK-17: failed audit insert rolls back the schedule update', async () => {
  const admin = await signIn();

  // Simulate an audit insertion failure on the temporary table only.
  await pool.query(
    'ALTER TABLE pg_temp.audit_event ADD CONSTRAINT fail_audit CHECK (false) NOT VALID',
  );

  try {
    const page = await admin.post().expect(500);

    // Internal database errors must not be exposed to the administrator.
    assert.doesNotMatch(page.text, /fail_audit/);

    await unchanged();
  } finally {
    await pool.query('ALTER TABLE pg_temp.audit_event DROP CONSTRAINT fail_audit');
  }
});
