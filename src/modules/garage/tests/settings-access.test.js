// T-23.1, US-BK-17, W-36
// Verify portal and role restrictions for garage settings.

import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { after, before, describe, test } from 'node:test';
import request from 'supertest';

process.env.APP_BASE_URL = 'http://app.localhost';
process.env.STAFF_BASE_URL = 'http://staff.localhost';
process.env.SESSION_SECRET ??= 'test-only-session-value';
process.env.NODE_ENV = 'development';
process.env.DEV_SIGN_IN_ENABLED = 'true';

const { createApp } = await import('../../../app.js');
const { query, closePool } = await import('../../../shared/db.js');
const { AUTH_FIXTURES } = await import('../../../shared/auth-fixtures.js');

const APP = 'app.localhost';
const STAFF = 'staff.localhost';

const app = createApp();

// Prepare fictional staff identities for access-control testing.
// Security events require an existing app_user record.
before(async () => {
  const { rows } = await query('SELECT current_database() AS name');

  assert.equal(
    rows[0].name,
    'garage_test',
    'Access-control tests must use the dedicated test database',
  );

  // US-BK-17: Supply missing test settings without changing an existing configuration.
  await query(
    `INSERT INTO garage_config (
       time_zone, operating_days, opening_time, closing_time,
       horizon_days, deposit_percent, self_cancel_minutes,
       max_active_bookings, max_checkout_holds, no_show_grace_minutes
     )
     VALUES ('Europe/London', 'MON-FRI', '09:00', '17:00', 60, 10, 120, 2, 1, 30)
     ON CONFLICT (id) DO NOTHING`,
  );

  const staffRoles = ['TECHNICIAN', 'GARAGE_ADMIN', 'TECH_ADMIN', 'SUPER_ADMIN'];

  for (const role of staffRoles) {
    const identity = AUTH_FIXTURES[role];

    await query(
      `INSERT INTO app_user (id, email, role, email_verified_at)
       VALUES ($1, $2, $3, now())
       ON CONFLICT (id) DO NOTHING`,
      [identity.id, `t23-${role.toLowerCase()}@example.test`, identity.role],
    );
  }
});

// Close the database connection pool after testing.
after(async () => {
  await closePool();
});

// Extract the CSRF token from the development sign-in form.
function csrfFrom(html) {
  return html.match(/name="_csrf" value="([^"]+)"/)?.[1];
}

// Sign in using the existing development authentication mechanism.
async function signedInAs(role, host) {
  const agent = request.agent(app);

  const form = await agent.get('/__dev/sign-in').set('Host', host).expect(200);

  const csrfToken = csrfFrom(form.text);

  assert.ok(csrfToken, 'Expected a CSRF token on the sign-in form');

  await agent
    .post('/__dev/sign-in')
    .set('Host', host)
    .type('form')
    .send({ _csrf: csrfToken, role })
    .expect(302);

  return agent;
}

// T-23.1: Garage settings access-control test suite.
describe('T-23.1 Garage settings access control', () => {
  test('Customer portal does not expose garage settings', async () => {
    const agent = await signedInAs('CUSTOMER', APP);

    await agent.get('/settings').set('Host', APP).expect(404);
  });

  test('Unauthenticated staff access is denied', async () => {
    await request(app).get('/settings').set('Host', STAFF).expect(403);
  });

  test('Technicians cannot access garage settings', async () => {
    const agent = await signedInAs('TECHNICIAN', STAFF);

    await agent.get('/settings').set('Host', STAFF).expect(403);
  });

  test('Technical administrators cannot access garage settings', async () => {
    const agent = await signedInAs('TECH_ADMIN', STAFF);

    await agent.get('/settings').set('Host', STAFF).expect(403);
  });

  test('Super administrators cannot access garage settings', async () => {
    const agent = await signedInAs('SUPER_ADMIN', STAFF);

    await agent.get('/settings').set('Host', STAFF).expect(403);
  });

  test('Garage administrators can access garage settings', async () => {
    const agent = await signedInAs('GARAGE_ADMIN', STAFF);

    const response = await agent.get('/settings').set('Host', STAFF).expect(200);

    assert.match(response.text, /<h1>Garage settings<\/h1>/);
  });

  test('Denied technician access creates a security event', async () => {
    const agent = await signedInAs('TECHNICIAN', STAFF);
    const marker = `T23-access-test-${randomUUID()}`;

    await agent.get('/settings').set('Host', STAFF).set('User-Agent', marker).expect(403);

    const { rows } = await query(
      `SELECT event_type, user_id, portal, request_id
       FROM security_event
       WHERE user_agent = $1`,
      [marker],
    );

    assert.equal(rows.length, 1);
    assert.equal(rows[0].event_type, 'ACCESS_DENIED');
    assert.equal(rows[0].user_id, AUTH_FIXTURES.TECHNICIAN.id);
    assert.equal(rows[0].portal, 'STAFF');
    assert.ok(rows[0].request_id);
  });
});
