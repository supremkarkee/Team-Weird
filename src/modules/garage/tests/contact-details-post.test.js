// T-23.2, US-PUB-01, BR-25, W-36, ERD §3 (change log, 17 Dec 2026)
// NFR-SEC-02, NFR-SEC-08
// HTTP integration tests for the garage contact details form.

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
const action = 'updateContactDetails';

// Fictional details stored before each test.
const original = {
  contactPhone: '+441632960000',
  contactEmail: 'old@garage.example.test',
  contactAddress: '1 Old Road\nTesttown TE1 1ST',
};

// A valid submission, as typed into the form.
const typed = {
  contactPhone: '01632 960123',
  contactEmail: 'Hello@Garage.Example.Test',
  contactAddress: '2 New Street\r\nTesttown TE2 2ND',
};

// The same submission as it must be stored.
const stored = {
  contact_phone: '+441632960123',
  contact_email: 'hello@garage.example.test',
  contact_address: '2 New Street\nTesttown TE2 2ND',
};

before(async () => {
  const { rows } = await pool.query(`
    SELECT current_database() AS name, current_setting('search_path') AS path
  `);
  assert.deepEqual(rows[0], { name: 'garage_test', path: 'pg_temp' });

  await pool.query(`
    CREATE TEMP TABLE garage_config (LIKE public.garage_config INCLUDING ALL);
    CREATE TEMP TABLE calendar_day (LIKE public.calendar_day INCLUDING ALL);
    CREATE TEMP TABLE bay (LIKE public.bay INCLUDING ALL);
    CREATE TEMP TABLE service_type (LIKE public.service_type INCLUDING DEFAULTS INCLUDING CONSTRAINTS);
    ALTER TABLE pg_temp.service_type ADD PRIMARY KEY (id);
    CREATE TEMP TABLE audit_event (LIKE public.audit_event INCLUDING ALL);
    CREATE TEMP TABLE app_user (LIKE public.app_user INCLUDING ALL);
    CREATE TEMP TABLE session (LIKE public.session INCLUDING ALL);
    CREATE TEMP TABLE security_event (LIKE public.security_event INCLUDING ALL);
  `);
});

beforeEach(async () => {
  await pool.query('TRUNCATE pg_temp.session, pg_temp.app_user');

  for (const role of ['GARAGE_ADMIN', 'TECHNICIAN']) {
    const fixture = AUTH_FIXTURES[role];
    await pool.query(
      `INSERT INTO pg_temp.app_user (id, email, role, status, email_verified_at)
       VALUES ($1, $2, $3, 'ACTIVE', now())`,
      [fixture.id, `${role.toLowerCase()}@garage-test.example`, fixture.role],
    );
  }

  await pool.query(`
    TRUNCATE pg_temp.garage_config, pg_temp.service_type, pg_temp.bay,
             pg_temp.calendar_day, pg_temp.audit_event, pg_temp.security_event
  `);
  await pool.query(
    `INSERT INTO pg_temp.garage_config (
       time_zone, operating_days, opening_time, closing_time, horizon_days,
       deposit_percent, self_cancel_minutes, max_active_bookings, max_checkout_holds,
       no_show_grace_minutes, contact_phone, contact_email, contact_address)
     VALUES ('Europe/London', 'MON-FRI', '09:00', '17:00', 60, 10, 120, 2, 1, 30, $1, $2, $3)`,
    [original.contactPhone, original.contactEmail, original.contactAddress],
  );
  await pool.query('INSERT INTO pg_temp.bay (bay_number) VALUES (1), (2), (3), (4)');
});

after(async () => {
  await pool.end();
});

function token(html) {
  const match = html.match(/name="_csrf"\s+value="([^"]+)"/);
  assert.ok(match, 'Expected a CSRF token');
  return match[1];
}

function contactForm(html) {
  const forms = html.match(/<form\b[^>]*>[\s\S]*?<\/form>/g);
  const form = forms?.find((entry) => /name="action"\s+value="updateContactDetails"/.test(entry));
  assert.ok(form, 'Expected the contact details form');
  return form;
}

async function signIn(role = 'GARAGE_ADMIN') {
  const agent = request.agent(app);
  const path = '/__dev/sign-in';
  const form = await agent.get(path).set('Host', host).expect(200);

  await agent
    .post(path)
    .set('Host', host)
    .type('form')
    .send({ role, _csrf: token(form.text) })
    .expect(302);

  // Obtain a fresh token following session regeneration.
  const page = role === 'GARAGE_ADMIN' ? '/settings' : path;
  const current = await agent.get(page).set('Host', host).expect(200);
  const csrf = role === 'GARAGE_ADMIN' ? token(contactForm(current.text)) : token(current.text);

  return {
    get: () => agent.get('/settings').set('Host', host),
    post: (changes = {}) =>
      agent
        .post('/settings')
        .set('Host', host)
        .type('form')
        .send({ action, _csrf: csrf, ...typed, ...changes }),
  };
}

async function configuration() {
  const { rows } = await pool.query('SELECT * FROM pg_temp.garage_config WHERE id = 1');
  assert.equal(rows.length, 1);
  return rows[0];
}

async function events() {
  const { rows } = await pool.query(`
    SELECT * FROM pg_temp.audit_event
    WHERE action = 'CONFIG_CHANGED' AND entity_type = 'GARAGE_CONFIG'
    ORDER BY occurred_at
  `);
  return rows;
}

// A refused submission must leave the configuration and audit history unchanged.
async function reject(client, changes, status) {
  const previous = await configuration();
  const previousEvents = await events();
  const response = await client.post(changes).expect(status);
  assert.deepEqual(await configuration(), previous);
  assert.deepEqual(await events(), previousEvents);
  return response.text;
}

test('W-36: administrator sees a protected contact form with the current details', async () => {
  const admin = await signIn();
  const form = contactForm((await admin.get().expect(200)).text);

  assert.match(form, /name="_csrf"/);
  assert.match(form, /value="\+441632960000"/);
  assert.match(form, /value="old@garage\.example\.test"/);
  assert.match(
    form,
    /<textarea[^>]*name="contactAddress"[^>]*>1 Old Road\nTesttown TE1 1ST<\/textarea>/,
  );
});

test('T-23.2: administrator saves contact details in their stored form', async () => {
  const admin = await signIn();
  const response = await admin.post().expect(303);
  assert.equal(response.headers.location, '/settings');

  const saved = await configuration();
  assert.deepEqual(
    {
      contact_phone: saved.contact_phone,
      contact_email: saved.contact_email,
      contact_address: saved.contact_address,
    },
    stored,
  );
  assert.equal(saved.updated_by, adminId);

  const page = await admin.get().expect(200);
  assert.match(page.text, /Contact details saved\./);
});

test('T-23.2: getSettings returns the saved details to other modules', async () => {
  const admin = await signIn();
  await admin.post().expect(303);

  const { getSettings } = await import('../index.js');
  const settings = await getSettings();
  assert.equal(settings.contactPhone, stored.contact_phone);
  assert.equal(settings.contactEmail, stored.contact_email);
  assert.equal(settings.contactAddress, stored.contact_address);
});

test('ERD §7: a change writes one audit event naming the changed fields only', async () => {
  const admin = await signIn();
  await admin.post({
    contactEmail: original.contactEmail,
    contactAddress: original.contactAddress,
  });

  const [event, ...others] = await events();
  assert.equal(others.length, 0);
  assert.equal(event.actor_user_id, adminId);
  assert.equal(event.actor_role_snapshot, 'GARAGE_ADMIN');
  assert.deepEqual(event.details, {
    contactPhone: { from: original.contactPhone, to: stored.contact_phone },
  });
});

test('Unchanged contact details write nothing and create no audit event', async () => {
  const admin = await signIn();
  const before = await configuration();

  await admin.post(original).expect(303);
  assert.deepEqual(await configuration(), before);
  assert.equal((await events()).length, 0);

  const page = await admin.get().expect(200);
  assert.match(page.text, /No changes were needed\./);
});

for (const [name, changes] of [
  ['a phone number that is not a UK number', { contactPhone: '+1 202 555 0100' }],
  ['a national number starting 00', { contactPhone: '00123456789' }],
  ['an invalid email address', { contactEmail: 'not-an-email' }],
  ['an empty address', { contactAddress: '   ' }],
  ['an address over 300 characters', { contactAddress: 'x'.repeat(301) }],
]) {
  test(`T-23.2: refuse ${name} with field feedback and no change`, async () => {
    const admin = await signIn();
    const html = await reject(admin, changes, 400);
    assert.match(html, /Contact details could not be saved/);
    assert.match(html, /aria-invalid="true"/);
  });
}

test('Refused input is shown back escaped, never as markup', async () => {
  const admin = await signIn();
  const html = await reject(admin, { contactEmail: '<script>alert(1)</script>' }, 400);
  assert.doesNotMatch(html, /<script>alert\(1\)<\/script>/);
  assert.match(html, /&lt;script&gt;alert\(1\)&lt;\/script&gt;/);
});

test('NFR-SEC-08: missing CSRF token blocks contact details updates', async () => {
  const admin = await signIn();
  await reject(admin, { _csrf: undefined }, 403);
});

test('NFR-SEC-08: invalid CSRF token blocks contact details updates', async () => {
  const admin = await signIn();
  await reject(admin, { _csrf: 'not-the-token' }, 403);
});

test('US-BK-17: technician with a valid CSRF token cannot update contact details', async () => {
  const technician = await signIn('TECHNICIAN');
  await reject(technician, {}, 403);
});

test('NFR-SEC-02: submitted fields cannot set the actor or other settings', async () => {
  const admin = await signIn();
  await admin
    .post({
      updated_by: AUTH_FIXTURES.TECHNICIAN.id,
      depositPercent: '50',
      deposit_percent: '50',
      openingTime: '06:00',
    })
    .expect(303);

  const saved = await configuration();
  assert.equal(saved.updated_by, adminId);
  assert.equal(saved.deposit_percent, 10);
  assert.equal(saved.opening_time, '09:00:00');
  assert.equal(saved.contact_phone, stored.contact_phone);
});
