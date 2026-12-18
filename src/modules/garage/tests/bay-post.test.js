// T-23.1, US-BK-17, CFG-08, BR-31
// HTTP integration tests for garage bay management.

import assert from 'node:assert/strict';
import { after, before, beforeEach, test } from 'node:test';
import request from 'supertest';

// Restrict execution to the dedicated test database.
const url = new URL(process.env.DATABASE_URL);

assert.equal(url.pathname, '/garage_test', 'Run against garage_test only');

// Isolate application queries from persistent database records.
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

// Temporary PostgreSQL tables require a shared connection.
pool.options.max = 1;
pool.options.idleTimeoutMillis = 0;

const app = createApp();
const host = 'staff.localhost';
const adminId = AUTH_FIXTURES.GARAGE_ADMIN.id;

// Create isolated database tables.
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
      SELECT
        bay_number,
        day,
        status,
        start_at,
        end_at,
        expires_at
      FROM public.booking
      WITH NO DATA;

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

// Restore a predictable four-bay garage before every test.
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
      pg_temp.bay,
      pg_temp.calendar_day,
      pg_temp.booking,
      pg_temp.audit_event,
      pg_temp.security_event;

    INSERT INTO pg_temp.bay (bay_number)
    VALUES (1), (2), (3), (4);
  `);
});

// Remove temporary database tables by closing the connection.
after(async () => {
  await pool.end();
});

// Extract the CSRF token from a rendered form.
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
          bayNumber: '4',
          _csrf: csrf,
          ...changes,
        }),
  };
}

// Retrieve the current database state of a physical bay.
async function bayState(bayNumber = 4) {
  const { rows } = await pool.query(
    `SELECT
       bay_number,
       is_active,
       deactivated_at IS NOT NULL AS timestamp_recorded
     FROM pg_temp.bay
     WHERE bay_number = $1`,
    [bayNumber],
  );

  assert.equal(rows.length, 1);

  return rows[0];
}

// Count active physical bays.
async function activeCapacity() {
  const { rows } = await pool.query(`
    SELECT COUNT(*)::int AS total
    FROM pg_temp.bay
    WHERE is_active = true
  `);

  return rows[0].total;
}

// Retrieve bay management audit events.
async function auditEvents() {
  const { rows } = await pool.query(`
    SELECT
      action,
      entity_type,
      actor_type,
      actor_user_id,
      actor_role_snapshot,
      details,
      request_id IS NOT NULL AS request_id_recorded
    FROM pg_temp.audit_event
    WHERE action IN ('BAY_RETIRED', 'BAY_REACTIVATED')
    ORDER BY occurred_at
  `);

  return rows;
}

// Prepare an existing retirement for reactivation tests.
async function prepareRetiredBay() {
  await pool.query(`
    UPDATE pg_temp.bay
    SET is_active = false,
        deactivated_at = clock_timestamp()
    WHERE bay_number = 4
  `);
}

// Verify that all four physical bays remain active.
async function expectActive() {
  assert.deepEqual(await bayState(), {
    bay_number: 4,
    is_active: true,
    timestamp_recorded: false,
  });

  assert.equal(await activeCapacity(), 4);
}

// Verify that Bay 4 remains retired.
async function expectRetired() {
  assert.deepEqual(await bayState(), {
    bay_number: 4,
    is_active: false,
    timestamp_recorded: true,
  });

  assert.equal(await activeCapacity(), 3);
}

// Test 1: Administrator interface rendering.
test('W-36: administrator receives protected bay management forms', async () => {
  const admin = await signIn();

  const page = await admin.get().expect(200);

  assert.match(page.text, /Garage bay management/);
  assert.match(page.text, /Total active bays: 4/);

  const forms = page.text
    .match(/<form\b[^>]*>[\s\S]*?<\/form>/g)
    ?.filter((item) => item.includes('value="retireBay"'));

  assert.ok(forms);
  assert.equal(forms.length, 4);

  for (let number = 1; number <= 4; number += 1) {
    const form = forms.find((item) => item.includes(`aria-label="Retire bay ${number}"`));

    assert.ok(form);
    assert.match(form, /name="bayNumber"/);
    assert.ok(form.includes(`value="${number}"`));
    assert.ok(token(form));
  }
});

// Test 2: Successful retirement through the settings route.
test('CFG-08: administrator retires a bay and capacity decreases', async () => {
  const admin = await signIn();

  await admin.post('retireBay').expect(303).expect('Location', '/settings');

  const page = await admin.get().expect(200);

  assert.match(page.text, /Garage bay retired\./);
  assert.match(page.text, /Total active bays: 3/);
  assert.match(page.text, /aria-label="Reactivate bay 4"/);

  await expectRetired();

  const events = await auditEvents();

  assert.equal(events.length, 1);
  assert.equal(events[0].action, 'BAY_RETIRED');
  assert.equal(events[0].entity_type, 'BAY');
  assert.equal(events[0].actor_type, 'USER');
  assert.equal(events[0].actor_user_id, adminId);
  assert.equal(events[0].actor_role_snapshot, 'GARAGE_ADMIN');
  assert.equal(events[0].request_id_recorded, true);
  assert.equal(events[0].details.bayNumber, 4);

  assert.deepEqual(events[0].details.isActive, {
    from: true,
    to: false,
  });

  // The confirmation must only appear once.
  const refreshed = await admin.get().expect(200);

  assert.doesNotMatch(refreshed.text, /Garage bay retired\./);
});

// Test 3: Successful reactivation.
test('CFG-08: administrator reactivates a bay and restores capacity', async () => {
  await prepareRetiredBay();

  const admin = await signIn();

  const initial = await admin.get().expect(200);

  const form = initial.text
    .match(/<form\b[^>]*>[\s\S]*?<\/form>/g)
    ?.find((item) => item.includes('value="reactivateBay"'));

  assert.ok(form);
  assert.ok(form.includes('value="4"'));

  await admin
    .post('reactivateBay', {
      _csrf: token(form),
    })
    .expect(303)
    .expect('Location', '/settings');

  const page = await admin.get().expect(200);

  assert.match(page.text, /Garage bay reactivated\./);
  assert.match(page.text, /Total active bays: 4/);
  assert.match(page.text, /aria-label="Retire bay 4"/);

  await expectActive();

  const events = await auditEvents();

  assert.equal(events.length, 1);
  assert.equal(events[0].action, 'BAY_REACTIVATED');
  assert.equal(events[0].actor_user_id, adminId);
  assert.equal(events[0].request_id_recorded, true);
  assert.equal(events[0].details.bayNumber, 4);

  assert.deepEqual(events[0].details.isActive, {
    from: false,
    to: true,
  });
});

// Test 4: Duplicate retirement prevention.
test('CFG-08: repeated retirement produces no duplicate audit event', async () => {
  await prepareRetiredBay();

  const admin = await signIn();

  await admin.post('retireBay').expect(303);

  const page = await admin.get().expect(200);

  assert.match(page.text, /This garage bay is already retired\./);

  await expectRetired();

  assert.equal((await auditEvents()).length, 0);
});

// Test 5: Duplicate reactivation prevention.
test('CFG-08: repeated reactivation produces no duplicate audit event', async () => {
  const admin = await signIn();

  await admin.post('reactivateBay').expect(303);

  const page = await admin.get().expect(200);

  assert.match(page.text, /This garage bay is already active\./);

  await expectActive();

  assert.equal((await auditEvents()).length, 0);
});

// Tests 6-9: CSRF protection and role-based authorisation.
for (const action of ['retireBay', 'reactivateBay']) {
  test(`NFR-SEC-08: missing CSRF token prevents ${action}`, async () => {
    if (action === 'reactivateBay') {
      await prepareRetiredBay();
    }

    const admin = await signIn();

    const original = await bayState();
    const capacity = await activeCapacity();

    await admin.post(action, { _csrf: undefined }).expect(403);

    assert.deepEqual(await bayState(), original);
    assert.equal(await activeCapacity(), capacity);
    assert.equal((await auditEvents()).length, 0);
  });

  test(`US-BK-17: technician cannot perform ${action} with a valid token`, async () => {
    if (action === 'reactivateBay') {
      await prepareRetiredBay();
    }

    const technician = await signIn('TECHNICIAN');

    const original = await bayState();
    const capacity = await activeCapacity();

    await technician.post(action).expect(403);

    assert.deepEqual(await bayState(), original);
    assert.equal(await activeCapacity(), capacity);
    assert.equal((await auditEvents()).length, 0);
  });
}

// Test 10: Invalid bay number validation.
test('Invalid bay number produces validation feedback', async () => {
  const admin = await signIn();

  const page = await admin
    .post('retireBay', {
      bayNumber: '-1',
    })
    .expect(400);

  assert.match(page.text, /Garage bay could not be updated/);
  assert.match(page.text, /Select a valid garage bay\./);

  await expectActive();

  assert.equal((await auditEvents()).length, 0);
});

// Test 11: Reject a physical bay that does not exist.
test('A nonexistent bay returns HTTP 404 without changing capacity', async () => {
  const admin = await signIn();

  const page = await admin
    .post('retireBay', {
      bayNumber: '99',
    })
    .expect(404);

  assert.match(page.text, /The selected garage bay does not exist\./);

  await expectActive();

  assert.equal((await auditEvents()).length, 0);
});

// Test 12: Protect existing confirmed booking allocations.
test('BR-31: confirmed booking prevents retirement through the settings route', async () => {
  await pool.query(`
    INSERT INTO pg_temp.booking (
      bay_number,
      status,
      start_at,
      end_at
    )
    VALUES (
      4,
      'CONFIRMED',
      now() + interval '1 hour',
      now() + interval '2 hours'
    )
  `);

  const admin = await signIn();

  const page = await admin.post('retireBay').expect(409);

  assert.match(page.text, /Garage bay could not be updated/);
  assert.match(page.text, /active booking depends on it/);

  await expectActive();

  assert.equal((await auditEvents()).length, 0);

  const { rows } = await pool.query(`
    SELECT bay_number, status
    FROM pg_temp.booking
  `);

  assert.equal(rows.length, 1);
  assert.equal(rows[0].bay_number, 4);
  assert.equal(rows[0].status, 'CONFIRMED');
});

// Test 13: Additional form fields must not override the session identity.
test('NFR-SEC-02: submitted identity fields cannot override the authenticated administrator', async () => {
  const admin = await signIn();

  await admin
    .post('retireBay', {
      actorUserId: '00000000-0000-4000-8000-000000000099',
      actorRoleSnapshot: 'TECHNICIAN',
      isActive: 'true',
    })
    .expect(303);

  await expectRetired();

  const events = await auditEvents();

  assert.equal(events.length, 1);
  assert.equal(events[0].actor_user_id, adminId);
  assert.equal(events[0].actor_role_snapshot, 'GARAGE_ADMIN');
  assert.equal(events[0].details.bayNumber, 4);
  assert.equal(events[0].details.isActive.to, false);
});
