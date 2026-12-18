// T-23.1, US-BK-17, W-36
// CFG-11, CFG-13, CFG-14, CFG-15, BR-19, EC-26
// NFR-SEC-02, NFR-SEC-08
// HTTP integration tests for garage booking settings.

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

const action = 'updateBookingSettings';

// Original garage booking settings.
const original = {
  depositPercent: '10',
  maxActiveBookings: '2',
  maxCheckoutHolds: '1',
  noShowGraceMinutes: '30',
};

// Valid replacement booking settings.
const updated = {
  depositPercent: '20',
  maxActiveBookings: '4',
  maxCheckoutHolds: '2',
  noShowGraceMinutes: '45',
};

// Create isolated PostgreSQL tables.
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
      (LIKE public.service_type INCLUDING DEFAULTS
       INCLUDING CONSTRAINTS);

    ALTER TABLE pg_temp.service_type
      ADD PRIMARY KEY (id);

    ALTER TABLE pg_temp.service_type
      ADD CONSTRAINT service_type_name_uq UNIQUE (name);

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
  `);
});

// Restore predictable fictional data before every test.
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
      pg_temp.service_type,
      pg_temp.bay,
      pg_temp.calendar_day,
      pg_temp.booking,
      pg_temp.audit_event,
      pg_temp.security_event;

    INSERT INTO pg_temp.garage_config (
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

    INSERT INTO pg_temp.bay (bay_number)
    VALUES (1), (2), (3), (4);

    INSERT INTO pg_temp.service_type (
      id,
      name,
      duration_minutes,
      price_pence,
      is_active
    )
    VALUES (
      '11111111-1111-4111-8111-111111111111',
      'Basic Service',
      60,
      6000,
      true
    );
  `);
});

// Remove temporary tables by closing the connection.
after(async () => {
  await pool.end();
});

// Extract a CSRF token from a rendered form.
function token(html) {
  const match = html.match(/name="_csrf"\s+value="([^"]+)"/);

  assert.ok(match, 'Expected a CSRF token');

  return match[1];
}

// Locate the booking configuration form.
function bookingForm(html) {
  const forms = html.match(/<form\b[^>]*>[\s\S]*?<\/form>/g);

  const form = forms?.find((entry) => /name="action"\s+value="updateBookingSettings"/.test(entry));

  assert.ok(form, 'Expected the booking settings form');

  return form;
}

// Locate a named input within the booking configuration form.
function bookingInput(html, name) {
  const form = bookingForm(html);

  const inputs = form.match(/<input\b[^>]*>/g);

  const input = inputs?.find((entry) => entry.includes(`name="${name}"`));

  assert.ok(input, `Expected input for ${name}`);

  return input;
}

// Verify the displayed values of all four booking controls.
function assertFormValues(html, values) {
  for (const [field, value] of Object.entries(values)) {
    const input = bookingInput(html, field);

    assert.ok(input.includes(`value="${value}"`), `Expected ${field} to display ${value}`);
  }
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

  // Obtain a fresh token following session regeneration.
  const page = role === 'GARAGE_ADMIN' ? '/settings' : path;

  const current = await agent.get(page).set('Host', host).expect(200);

  const csrf = role === 'GARAGE_ADMIN' ? token(bookingForm(current.text)) : token(current.text);

  return {
    get: () => agent.get('/settings').set('Host', host),

    post: (changes = {}) =>
      agent
        .post('/settings')
        .set('Host', host)
        .type('form')
        .send({
          action,
          _csrf: csrf,
          ...updated,
          ...changes,
        }),
  };
}

// Read the complete garage configuration from PostgreSQL.
async function configuration() {
  const { rows } = await pool.query(`
    SELECT *
    FROM pg_temp.garage_config
    WHERE id = 1
  `);

  assert.equal(rows.length, 1);

  return rows[0];
}

// Retrieve configuration audit events.
async function events() {
  const { rows } = await pool.query(`
    SELECT *
    FROM pg_temp.audit_event
    WHERE action = 'CONFIG_CHANGED'
      AND entity_type = 'GARAGE_CONFIG'
    ORDER BY occurred_at
  `);

  return rows;
}

// A refused submission must preserve configuration and audit history.
async function reject(client, changes, status) {
  const previous = await configuration();
  const previousEvents = await events();

  const response = await client.post(changes).expect(status);

  assert.deepEqual(await configuration(), previous);
  assert.deepEqual(await events(), previousEvents);

  return response.text;
}

// Introduce a fictional low-price active service.
async function addBoundaryService(pricePence) {
  await pool.query(
    `INSERT INTO pg_temp.service_type (
       id,
       name,
       duration_minutes,
       price_pence,
       is_active
     )
     VALUES (
       '22222222-2222-4222-8222-222222222222',
       'Financial Boundary Service',
       60,
       $1,
       true
     )`,
    [pricePence],
  );
}

// Test 1: The administrator receives a protected form.
test('W-36: administrator receives a protected booking settings form', async () => {
  const admin = await signIn();

  const page = await admin.get().expect(200);

  const form = bookingForm(page.text);

  assert.match(page.text, /Edit booking settings/);
  assert.match(form, /method="post"/);
  assert.match(form, /action="\/settings"/);
  assert.match(form, /Save booking settings/);

  assert.ok(token(form));

  assert.match(page.text, /remaining balance of at least 1p/);

  assert.equal((await events()).length, 0);
});

// Test 2: Existing settings must populate the form.
test('W-36: booking settings display existing values and numeric boundaries', async () => {
  const admin = await signIn();

  const page = await admin.get().expect(200);

  assertFormValues(page.text, original);

  const deposit = bookingInput(page.text, 'depositPercent');
  const bookings = bookingInput(page.text, 'maxActiveBookings');
  const holds = bookingInput(page.text, 'maxCheckoutHolds');
  const grace = bookingInput(page.text, 'noShowGraceMinutes');

  assert.match(deposit, /min="1"/);
  assert.match(deposit, /max="99"/);

  assert.match(bookings, /min="1"/);
  assert.match(holds, /min="1"/);
  assert.match(grace, /min="0"/);

  for (const input of [deposit, bookings, holds, grace]) {
    assert.match(input, /type="number"/);
    assert.match(input, /step="1"/);
    assert.match(input, /\brequired\b/);
  }
});

// Test 3: A successful update redirects and displays confirmation once.
test('US-BK-17: administrator saves booking settings and receives one notification', async () => {
  const admin = await signIn();

  await admin.post().expect(303).expect('Location', '/settings');

  const first = await admin.get().expect(200);

  assert.match(first.text, /Booking settings saved\./);

  const second = await admin.get().expect(200);

  assert.doesNotMatch(second.text, /Booking settings saved\./);

  const config = await configuration();

  assert.equal(config.deposit_percent, 20);
  assert.equal(config.max_active_bookings, 4);
  assert.equal(config.max_checkout_holds, 2);
  assert.equal(config.no_show_grace_minutes, 45);

  assert.equal(config.updated_by, adminId);
});

// Test 4: Saved settings must persist when the page is refreshed.
test('Updated booking settings persist across subsequent page requests', async () => {
  const admin = await signIn();

  await admin.post().expect(303);

  await admin.get().expect(200);

  const refreshed = await admin.get().expect(200);

  assertFormValues(refreshed.text, updated);

  const config = await configuration();

  assert.equal(config.horizon_days, 60);
  assert.equal(config.self_cancel_minutes, 120);
  assert.equal(config.time_zone, 'Europe/London');
});

// Test 5: Identical submissions must not create an audit event.
test('Unchanged booking settings create no configuration audit event', async () => {
  const admin = await signIn();

  const previous = await configuration();

  await admin.post(original).expect(303);

  const page = await admin.get().expect(200);

  assert.match(page.text, /No changes were needed\./);

  assert.deepEqual(await configuration(), previous);
  assert.deepEqual(await events(), []);
});

// Test 6: Verify complete audit details and administrator identity.
test('Booking settings changes record one accurate configuration audit event', async () => {
  const admin = await signIn();

  await admin.post().expect(303);

  const audit = await events();

  assert.equal(audit.length, 1);

  const event = audit[0];

  assert.equal(event.action, 'CONFIG_CHANGED');
  assert.equal(event.entity_type, 'GARAGE_CONFIG');
  assert.equal(event.actor_type, 'USER');
  assert.equal(event.actor_user_id, adminId);
  assert.equal(event.actor_role_snapshot, 'GARAGE_ADMIN');

  assert.ok(event.request_id);

  assert.deepEqual(event.details, {
    depositPercent: {
      from: 10,
      to: 20,
    },
    maxActiveBookings: {
      from: 2,
      to: 4,
    },
    maxCheckoutHolds: {
      from: 1,
      to: 2,
    },
    noShowGraceMinutes: {
      from: 30,
      to: 45,
    },
  });
});

// Test 7: Missing CSRF tokens must prevent writes.
test('NFR-SEC-08: missing CSRF token blocks booking settings updates', async () => {
  const admin = await signIn();

  await reject(
    admin,
    {
      _csrf: undefined,
    },
    403,
  );
});

// Test 8: Invalid CSRF tokens must prevent writes.
test('NFR-SEC-08: invalid CSRF token blocks booking settings updates', async () => {
  const admin = await signIn();

  await reject(
    admin,
    {
      _csrf: 'invalid-test-token',
    },
    403,
  );
});

// Test 9: A valid CSRF token does not grant administrator privileges.
test('US-BK-17: technician with a valid CSRF token cannot update booking settings', async () => {
  const technician = await signIn('TECHNICIAN');

  await reject(technician, {}, 403);
});

// Tests 10-14: Verify server-side numeric validation.
const invalidSettings = [
  {
    name: 'CFG-11: reject a zero deposit percentage',
    field: 'depositPercent',
    value: '0',
  },
  {
    name: 'CFG-11: reject a 100 percent deposit',
    field: 'depositPercent',
    value: '100',
  },
  {
    name: 'CFG-13: reject a zero active booking limit',
    field: 'maxActiveBookings',
    value: '0',
  },
  {
    name: 'CFG-14: reject a zero checkout hold limit',
    field: 'maxCheckoutHolds',
    value: '0',
  },
  {
    name: 'CFG-15: reject a negative no-show grace period',
    field: 'noShowGraceMinutes',
    value: '-1',
  },
];

for (const { name, field, value } of invalidSettings) {
  test(name, async () => {
    const admin = await signIn();

    const html = await reject(
      admin,
      {
        [field]: value,
      },
      400,
    );

    assert.match(html, /Booking settings could not be saved/);

    const input = bookingInput(html, field);

    assert.match(input, /aria-invalid="true"/);

    assert.ok(html.includes(`id="${field}-error"`), `Expected validation feedback for ${field}`);

    // Preserve valid and invalid submitted values for correction.
    assertFormValues(html, {
      ...updated,
      [field]: value,
    });
  });
}

// Test 15: A proposed deposit must remain chargeable.
test('EC-26: refuse a percentage producing a zero deposit on an active service', async () => {
  await pool.query(`
    UPDATE pg_temp.garage_config
    SET deposit_percent = 25
    WHERE id = 1
  `);

  await addBoundaryService(4);

  const admin = await signIn();

  const html = await reject(
    admin,
    {
      depositPercent: '10',
    },
    400,
  );

  assert.match(html, /Choose a percentage that leaves at least 1p/);

  assert.match(bookingInput(html, 'depositPercent'), /aria-invalid="true"/);

  assert.equal((await configuration()).deposit_percent, 25);
});

// Test 16: The remaining balance must also remain chargeable.
test('EC-26: refuse a percentage producing a zero remaining balance', async () => {
  await addBoundaryService(50);

  const admin = await signIn();

  const html = await reject(
    admin,
    {
      depositPercent: '99',
    },
    400,
  );

  assert.match(html, /Choose a percentage that leaves at least 1p/);

  assert.match(bookingInput(html, 'depositPercent'), /aria-invalid="true"/);

  assert.equal((await configuration()).deposit_percent, 10);
});

// Test 17: Submitted identity and unrelated fields must be ignored.
test('NFR-SEC-02: submitted fields cannot override administrator identity or unrelated configuration', async () => {
  const admin = await signIn();

  const previous = await configuration();

  const forgedId = '99999999-9999-4999-8999-999999999999';

  await admin
    .post({
      updatedBy: forgedId,
      updated_by: forgedId,
      actorUserId: forgedId,
      role: 'SUPER_ADMIN',
      openingTime: '01:00',
      closingTime: '23:00',
      horizonDays: '999',
      selfCancelMinutes: '0',
      timeZone: 'UTC',
    })
    .expect(303);

  const current = await configuration();

  assert.equal(current.updated_by, adminId);

  assert.equal(current.opening_time, previous.opening_time);
  assert.equal(current.closing_time, previous.closing_time);
  assert.equal(current.horizon_days, previous.horizon_days);
  assert.equal(current.self_cancel_minutes, previous.self_cancel_minutes);
  assert.equal(current.time_zone, previous.time_zone);

  const audit = await events();

  assert.equal(audit.length, 1);
  assert.equal(audit[0].actor_user_id, adminId);
  assert.equal(audit[0].actor_role_snapshot, 'GARAGE_ADMIN');

  assert.deepEqual(Object.keys(audit[0].details).sort(), Object.keys(updated).sort());
});

// Test 18: Unsupported actions must not modify configuration.
test('Unsupported booking settings actions return HTTP 400 without database changes', async () => {
  const admin = await signIn();

  await reject(
    admin,
    {
      action: 'unsupportedBookingAction',
    },
    400,
  );
});
