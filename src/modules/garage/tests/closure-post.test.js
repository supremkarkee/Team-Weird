// T-23.1, US-BK-17, CFG-03, BR-31
// HTTP integration tests for garage closure management.

import assert from 'node:assert/strict';
import { after, before, beforeEach, test } from 'node:test';
import request from 'supertest';

// Restrict execution to the dedicated test database.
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

// Keep temporary tables on one PostgreSQL connection.
pool.options.max = 1;
pool.options.idleTimeoutMillis = 0;

const app = createApp();
const host = 'staff.localhost';
const adminId = AUTH_FIXTURES.GARAGE_ADMIN.id;

let day;

// Create isolated tables for application requests.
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
      SELECT day, status, start_at, end_at, expires_at
      FROM public.booking WITH NO DATA;

    INSERT INTO bay (bay_number)
    VALUES (1);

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

  const result = await pool.query(`
    SELECT to_char(
      (now() AT TIME ZONE 'Europe/London')::date + 1,
      'YYYY-MM-DD'
    ) AS day
  `);

  day = result.rows[0].day;
});

// Restore an open calendar date before each test.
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
      pg_temp.calendar_day,
      pg_temp.booking,
      pg_temp.audit_event,
      pg_temp.security_event
  `);

  await pool.query('INSERT INTO pg_temp.calendar_day (day) VALUES ($1)', [day]);
});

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

  // Obtain a fresh token after session regeneration.
  const page = role === 'GARAGE_ADMIN' ? '/settings' : path;

  const current = await agent.get(page).set('Host', host).expect(200);

  const csrf = token(current.text);

  return {
    get: () => agent.get('/settings').set('Host', host),

    post: (action, changes = {}) =>
      agent
        .post('/settings')
        .set('Host', host)
        .type('form')
        .send({
          action,
          day,
          _csrf: csrf,
          ...changes,
        }),
  };
}

// Read the stored calendar state.
async function calendarState() {
  const { rows } = await pool.query(
    `SELECT
       is_closed,
       closure_reason,
       closed_by,
       closed_at IS NOT NULL AS timestamp_recorded
     FROM pg_temp.calendar_day
     WHERE day = $1`,
    [day],
  );

  assert.equal(rows.length, 1);

  return rows[0];
}

// Retrieve closure-related audit records.
async function auditEvents() {
  const { rows } = await pool.query(`
    SELECT
      action,
      entity_type,
      actor_user_id,
      actor_role_snapshot,
      details,
      request_id IS NOT NULL AS request_id_recorded
    FROM pg_temp.audit_event
    WHERE action IN ('DAY_CLOSED', 'DAY_REOPENED')
    ORDER BY occurred_at
  `);

  return rows;
}

// Prepare an existing closure for reopening tests.
async function prepareClosure() {
  await pool.query(
    `UPDATE pg_temp.calendar_day
     SET is_closed = true,
         closure_reason = 'Workshop maintenance',
         closed_by = $2,
         closed_at = clock_timestamp()
     WHERE day = $1`,
    [day, adminId],
  );
}

// Verify that the date remains open.
async function assertOpen() {
  assert.deepEqual(await calendarState(), {
    is_closed: false,
    closure_reason: null,
    closed_by: null,
    timestamp_recorded: false,
  });
}

// Verify that the existing closure remains unchanged.
async function assertClosed() {
  assert.deepEqual(await calendarState(), {
    is_closed: true,
    closure_reason: 'Workshop maintenance',
    closed_by: adminId,
    timestamp_recorded: true,
  });
}

// W-36: Verify the closure form and its security token.
test('W-36: administrator receives a protected closure form', async () => {
  const admin = await signIn();

  const page = await admin.get().expect(200);

  assert.match(page.text, /Garage closures/);
  assert.match(page.text, /Add a closure date/);
  assert.match(page.text, /No garage closure dates are configured/);

  const form = page.text
    .match(/<form\b[^>]*>[\s\S]*?<\/form>/g)
    ?.find((item) => item.includes('value="close"'));

  assert.ok(form);
  assert.match(form, /name="day"/);
  assert.match(form, /name="closureReason"/);
  assert.ok(token(form));
});

// CFG-03: Save a closure and verify the audit record.
test('CFG-03: administrator closes a date and receives confirmation', async () => {
  const admin = await signIn();

  await admin
    .post('close', {
      closureReason: 'Workshop maintenance',
    })
    .expect(303)
    .expect('Location', '/settings');

  const page = await admin.get().expect(200);

  assert.match(page.text, /Garage closure saved\./);
  assert.match(page.text, /Workshop maintenance/);
  assert.ok(page.text.includes(`datetime="${day}"`));

  await assertClosed();

  const events = await auditEvents();

  assert.equal(events.length, 1);
  assert.equal(events[0].action, 'DAY_CLOSED');
  assert.equal(events[0].entity_type, 'CALENDAR_DAY');
  assert.equal(events[0].actor_user_id, adminId);
  assert.equal(events[0].actor_role_snapshot, 'GARAGE_ADMIN');
  assert.equal(events[0].request_id_recorded, true);
  assert.equal(events[0].details.day, day);

  assert.deepEqual(events[0].details.isClosed, {
    from: false,
    to: true,
  });
});

// CFG-03: Reopen a previously closed date.
test('CFG-03: reopening clears closure metadata and creates an audit event', async () => {
  await prepareClosure();

  const admin = await signIn();

  const initial = await admin.get().expect(200);

  const form = initial.text
    .match(/<form\b[^>]*>[\s\S]*?<\/form>/g)
    ?.find((item) => item.includes('value="reopen"'));

  assert.ok(form);
  assert.ok(form.includes(`value="${day}"`));

  await admin
    .post('reopen', {
      _csrf: token(form),
    })
    .expect(303)
    .expect('Location', '/settings');

  const page = await admin.get().expect(200);

  assert.match(page.text, /Garage date reopened\./);
  assert.match(page.text, /No garage closure dates are configured/);

  await assertOpen();

  const events = await auditEvents();

  assert.equal(events.length, 1);
  assert.equal(events[0].action, 'DAY_REOPENED');
  assert.equal(events[0].actor_user_id, adminId);
  assert.equal(events[0].request_id_recorded, true);
  assert.equal(events[0].details.day, day);

  assert.deepEqual(events[0].details.isClosed, {
    from: true,
    to: false,
  });
});

// Duplicate submissions must not create additional changes.
test('CFG-03: duplicate closure preserves the original reason and audit history', async () => {
  await prepareClosure();

  const admin = await signIn();

  await admin
    .post('close', {
      closureReason: 'Replacement reason',
    })
    .expect(303);

  const page = await admin.get().expect(200);

  assert.match(page.text, /This date is already closed\./);

  await assertClosed();

  assert.equal((await auditEvents()).length, 0);
});

test('CFG-03: reopening an already open date creates no audit event', async () => {
  const admin = await signIn();

  await admin.post('reopen').expect(303);

  const page = await admin.get().expect(200);

  assert.match(page.text, /This date is already open\./);

  await assertOpen();

  assert.equal((await auditEvents()).length, 0);
});

// Invalid calendar dates must be rejected.
test('CFG-03: invalid closure date returns validation feedback', async () => {
  const admin = await signIn();

  const page = await admin
    .post('close', {
      day: '2027-02-30',
    })
    .expect(400);

  assert.match(page.text, /Closure could not be saved/);
  assert.match(page.text, /Check the closure date and reason/);

  await assertOpen();

  assert.equal((await auditEvents()).length, 0);
});

// Verify authorisation and CSRF protection for both actions.
for (const action of ['close', 'reopen']) {
  test(`NFR-SEC-08: missing CSRF token prevents ${action}`, async () => {
    if (action === 'reopen') {
      await prepareClosure();
    }

    const admin = await signIn();
    const original = await calendarState();

    await admin.post(action, { _csrf: undefined }).expect(403);

    assert.deepEqual(await calendarState(), original);
    assert.equal((await auditEvents()).length, 0);
  });

  test(`US-BK-17: technician cannot perform ${action} with a valid token`, async () => {
    if (action === 'reopen') {
      await prepareClosure();
    }

    const technician = await signIn('TECHNICIAN');
    const original = await calendarState();

    await technician.post(action).expect(403);

    assert.deepEqual(await calendarState(), original);
    assert.equal((await auditEvents()).length, 0);
  });
}

// BR-31: Existing confirmed bookings must be protected.
test('BR-31: confirmed booking prevents closure through the settings route', async () => {
  await pool.query(
    `INSERT INTO pg_temp.booking (
       day,
       status,
       start_at,
       end_at
     )
     VALUES (
       $1::date,
       'CONFIRMED',
       ($1::date + time '11:00') AT TIME ZONE 'Europe/London',
       ($1::date + time '12:00') AT TIME ZONE 'Europe/London'
     )`,
    [day],
  );

  const admin = await signIn();

  const page = await admin
    .post('close', {
      closureReason: 'Workshop maintenance',
    })
    .expect(409);

  assert.match(page.text, /active booking depends on it/);

  await assertOpen();

  assert.equal((await auditEvents()).length, 0);
});
