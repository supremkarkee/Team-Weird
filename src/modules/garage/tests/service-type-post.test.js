// T-23.1, US-BK-17, BR-19, EC-26, EC-29
// HTTP integration tests for service management.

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
      (LIKE public.service_type INCLUDING DEFAULTS INCLUDING CONSTRAINTS);
    ALTER TABLE pg_temp.service_type ADD PRIMARY KEY (id);
    ALTER TABLE pg_temp.service_type ADD CONSTRAINT service_type_name_uq UNIQUE (name);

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
      pg_temp.service_type,
      pg_temp.bay,
      pg_temp.calendar_day,
      pg_temp.booking,
      pg_temp.audit_event,
      pg_temp.security_event;

    INSERT INTO pg_temp.bay (bay_number)
    VALUES (1), (2), (3), (4);
    UPDATE pg_temp.garage_config SET deposit_percent = 10;
    INSERT INTO pg_temp.service_type (id,name,duration_minutes,price_pence)
    VALUES ('11111111-1111-4111-8111-111111111111','Basic Service',60,6000);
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
          _csrf: csrf,
          ...changes,
        }),
  };
}

const serviceId = '11111111-1111-4111-8111-111111111111';
const form = {
  name: 'Seasonal Vehicle Inspection',
  description: 'Workshop inspection',
  durationMinutes: '120',
  price: '85.00',
};

async function catalogue() {
  return (await pool.query('SELECT * FROM pg_temp.service_type ORDER BY name')).rows;
}

async function events() {
  return (await pool.query('SELECT * FROM pg_temp.audit_event ORDER BY occurred_at')).rows;
}

async function inactive() {
  await pool.query('UPDATE pg_temp.service_type SET is_active = false');
}

// A rejected request must leave both the catalogue and audit history unchanged.
async function reject(client, action, data, status) {
  const beforeRows = await catalogue();
  const page = await client.post(action, data).expect(status);
  assert.deepEqual(await catalogue(), beforeRows);
  assert.deepEqual(await events(), []);
  return page.text;
}

function serviceForm(html, action) {
  const part = html
    .match(/<form\b[^>]*>[\s\S]*?<\/form>/g)
    ?.find((entry) => entry.includes('name="action" value="' + action + '"'));
  assert.ok(part, 'Missing form for ' + action);
  assert.match(part, /method="post" action="\/settings"/);
  if (action !== 'createService') {
    assert.ok(part.includes('name="serviceId" value="' + serviceId + '"'));
  }
  return token(part);
}

async function save(action, data, message) {
  const admin = await signIn();
  const initial = await admin.get().expect(200);
  const csrf = serviceForm(initial.text, action);
  await admin
    .post(action, { ...data, _csrf: csrf })
    .expect(303)
    .expect('Location', '/settings');
  const page = await admin.get().expect(200);
  assert.ok(page.text.includes(message));
  const refreshed = await admin.get().expect(200);
  assert.ok(!refreshed.text.includes(message));
  const audit = await events();
  assert.equal(audit.length, 1);
  const event = audit[0];
  assert.equal(event.entity_type, 'SERVICE_TYPE');
  assert.equal(event.action, action === 'createService' ? 'SERVICE_CREATED' : 'SERVICE_CHANGED');
  assert.equal(event.actor_user_id, adminId);
  assert.equal(event.actor_role_snapshot, 'GARAGE_ADMIN');
  assert.ok(event.request_id);
  if (action !== 'createService') assert.equal(event.entity_id, serviceId);
  return { html: page.text, event };
}

test('W-36: create a service using the signed-in administrator identity', async () => {
  const { html, event } = await save(
    'createService',
    {
      ...form,
      isActive: 'false',
      actorUserId: serviceId,
      pricePence: '1',
    },
    'Service created.',
  );
  assert.match(html, /Total active services: 2/);
  const rows = await catalogue();
  assert.equal(rows.length, 2);
  const created = rows.find((row) => row.name === form.name);
  assert.equal(created.id, event.entity_id);
  assert.equal(created.price_pence, 8500);
  assert.equal(created.duration_minutes, 120);
  assert.equal(created.is_active, true);
});

test('US-BK-17: edit the selected service and audit price and duration', async () => {
  const { html, event } = await save('updateService', { ...form, serviceId }, 'Service updated.');
  const [row] = await catalogue();
  assert.equal(row.name, form.name);
  assert.equal(row.description, form.description);
  assert.equal(row.price_pence, 8500);
  assert.equal(row.duration_minutes, 120);
  assert.ok(html.includes('value="85.00"'));
  assert.deepEqual(event.details.pricePence, { from: 6000, to: 8500 });
  assert.deepEqual(event.details.durationMinutes, { from: 60, to: 120 });
});

test('Deactivate without deleting the service', async () => {
  const { html, event } = await save('deactivateService', { serviceId }, 'Service deactivated.');
  assert.match(html, /Total active services: 0/);
  serviceForm(html, 'reactivateService');
  assert.equal((await catalogue())[0].is_active, false);
  assert.deepEqual(event.details.isActive, { from: true, to: false });
});

test('EC-29: reactivate a chargeable service', async () => {
  await inactive();
  const { html, event } = await save('reactivateService', { serviceId }, 'Service reactivated.');
  assert.match(html, /Total active services: 1/);
  serviceForm(html, 'deactivateService');
  assert.equal((await catalogue())[0].is_active, true);
  assert.deepEqual(event.details.isActive, { from: false, to: true });
});

for (const action of ['createService', 'updateService', 'deactivateService', 'reactivateService']) {
  const data =
    action === 'createService'
      ? form
      : action === 'updateService'
        ? { ...form, serviceId }
        : { serviceId };

  test('NFR-SEC-08: missing CSRF token blocks ' + action, async () => {
    if (action === 'reactivateService') await inactive();
    await reject(await signIn(), action, { ...data, _csrf: undefined }, 403);
  });

  test('US-BK-17: technician with valid token cannot perform ' + action, async () => {
    if (action === 'reactivateService') await inactive();
    await reject(await signIn('TECHNICIAN'), action, data, 403);
  });
}

test('Duplicate name returns field feedback and preserves submitted price', async () => {
  const html = await reject(
    await signIn(),
    'createService',
    { ...form, name: 'Basic Service' },
    400,
  );
  assert.match(html, /A service with this name already exists/);
  assert.ok(html.includes('value="85.00"'));
});

test('EC-26: reject a zero deposit on creation', async () => {
  const html = await reject(await signIn(), 'createService', { ...form, price: '0.04' }, 400);
  assert.match(html, /deposit and remaining balance greater than zero/);
});

test('EC-26: reject a zero balance on edit', async () => {
  await pool.query('UPDATE pg_temp.garage_config SET deposit_percent = 99');
  const html = await reject(
    await signIn(),
    'updateService',
    { ...form, serviceId, price: '0.50' },
    400,
  );
  assert.match(html, /deposit and remaining balance greater than zero/);
});

test('EC-29: reject reactivation when the current rate gives a zero deposit', async () => {
  await pool.query('UPDATE pg_temp.service_type SET is_active = false, price_pence = 4');
  const html = await reject(await signIn(), 'reactivateService', { serviceId }, 400);
  assert.match(html, /Service could not be reactivated/);
});

test('Reject a malformed service identifier', async () => {
  await reject(await signIn(), 'updateService', { ...form, serviceId: 'invalid' }, 400);
});

test('Missing service returns 404', async () => {
  await reject(
    await signIn(),
    'deactivateService',
    { serviceId: '22222222-2222-4222-8222-222222222222' },
    404,
  );
});

test('Repeated deactivation creates no duplicate audit entry', async () => {
  await inactive();
  const admin = await signIn();
  await reject(admin, 'deactivateService', { serviceId }, 303);
  const page = await admin.get().expect(200);
  assert.match(page.text, /No changes were needed/);
});
