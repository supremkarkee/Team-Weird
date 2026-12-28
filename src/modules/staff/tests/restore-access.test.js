// T-73.4: W-44 Restore access (US-SA-02, US-SA-03 AC2, AD-08, EC-52), through the real app on
// a schema of the test's own on garage_test. Emails are caught by an injected sendMail. The
// super admin is signed in with the test helper: break-glass.test.js covers the sign-in.
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { after, before, beforeEach, test } from 'node:test';
import request from 'supertest';
import { signInAs } from '../../../../tests/helpers/sign-in-as.js';
import { createOwnSchema } from '../../bookings/tests/helpers/own-schema.js';

process.env.NODE_ENV = 'development'; // plain-HTTP cookies for supertest
const own = await createOwnSchema('t73', [
  'app_user',
  'staff_profile',
  'customer_profile',
  'session',
  'security_event',
  'audit_event',
  'email_token',
]);
const { pool } = await import('../../../shared/db.js');
const { createApp } = await import('../../../app.js');

const STAFF = new URL(process.env.STAFF_BASE_URL).host;
const APP = new URL(process.env.APP_BASE_URL).host;
const HOME = '/restore-access';

const superAdmin = { id: randomUUID(), role: 'SUPER_ADMIN' };
const garageAdmin = { id: randomUUID(), role: 'GARAGE_ADMIN' };
const techAdmin = { id: randomUUID(), role: 'TECH_ADMIN' }; // the only tech admin
const technician = { id: randomUUID(), role: 'TECHNICIAN' };
const customer = { id: randomUUID(), role: 'CUSTOMER' };
const emailOf = ({ id }) => `${id}@test.invalid`;

const sent = [];
const app = createApp({ sendMail: async (email) => void sent.push(email) });

before(async () => {
  const { rows } = await pool.query('SELECT current_database() AS name');
  assert.equal(rows[0].name, 'garage_test');
});

after(async () => {
  await pool.end();
  await own.drop();
});

beforeEach(async () => {
  sent.length = 0;
  await pool.query(
    'TRUNCATE app_user, staff_profile, customer_profile, session, security_event, audit_event, email_token',
  );
  for (const user of [superAdmin, garageAdmin, techAdmin, technician, customer]) {
    // An unusable placeholder hash: these tests never sign in with a password
    await pool.query(
      `INSERT INTO app_user (id, email, password_hash, role, status, email_verified_at)
       VALUES ($1, $2, 'not-a-real-hash', $3, 'ACTIVE', now())`,
      [user.id, emailOf(user), user.role],
    );
    if (user.role === 'CUSTOMER') {
      await pool.query(
        `INSERT INTO customer_profile (user_id, full_name, phone_number)
         VALUES ($1, 'Test Customer', '+447700900123')`,
        [user.id],
      );
    } else {
      await pool.query('INSERT INTO staff_profile (user_id, full_name) VALUES ($1, $2)', [
        user.id,
        `Test ${user.role}`,
      ]);
    }
  }
});

const csrfFrom = (html) => html.match(/name="_csrf"\s+value="([^"]+)"/)?.[1];

/** A signed-in staff agent with its CSRF token. */
async function signedIn(user = superAdmin) {
  const agent = await signInAs(request.agent(app), user);
  const page = await agent.get('/change-password').set('Host', STAFF).expect(200);
  const csrf = csrfFrom(page.text);
  return {
    agent,
    get: (path) => agent.get(path).set('Host', STAFF),
    post: (path, body = {}) =>
      agent
        .post(path)
        .set('Host', STAFF)
        .type('form')
        .send({ _csrf: csrf, ...body }),
  };
}

/** A W-44 change; the flash message is on the page it redirects to. */
async function change(client, path) {
  const response = await client.post(path);
  assert.equal(response.status, 303, `${path} should redirect`);
  assert.equal(response.headers.location, HOME);
  return (await client.get(HOME).expect(200)).text;
}

async function account(id) {
  const { rows } = await pool.query('SELECT status, password_hash FROM app_user WHERE id = $1', [
    id,
  ]);
  return rows[0];
}

async function liveSessions(id) {
  const { rows } = await pool.query(
    'SELECT count(*)::int AS n FROM session WHERE user_id = $1 AND revoked_at IS NULL',
    [id],
  );
  return rows[0].n;
}

async function audits(action, entityId) {
  const { rows } = await pool.query(
    `SELECT actor_user_id, actor_role_snapshot, from_state, to_state
     FROM audit_event WHERE action = $1 AND entity_id = $2`,
    [action, entityId],
  );
  return rows;
}

async function securityEvents(eventType, userId) {
  const { rows } = await pool.query(
    'SELECT portal FROM security_event WHERE event_type = $1 AND user_id = $2',
    [eventType, userId],
  );
  return rows;
}

test('US-SA-02 AC1, AD-08: W-44 lists only the garage admin and tech admin accounts', async () => {
  const client = await signedIn();
  const { text } = await client.get(HOME).expect(200);
  assert.match(text, new RegExp(emailOf(garageAdmin)));
  assert.match(text, new RegExp(emailOf(techAdmin)));
  for (const other of [superAdmin, technician, customer]) {
    assert.doesNotMatch(text, new RegExp(other.id), `${other.role} is not listed`);
  }
  assert.match(text, /Restore access/);
});

test('US-SA-02 AC1: disabling a garage admin applies at once and ends all their sessions', async () => {
  await signInAs(request.agent(app), garageAdmin);
  await signInAs(request.agent(app), garageAdmin);
  assert.equal(await liveSessions(garageAdmin.id), 2);

  const client = await signedIn();
  const page = await change(client, `${HOME}/${garageAdmin.id}/disable`);
  assert.match(page, /Account disabled\. They have been signed out everywhere\./);
  assert.equal((await account(garageAdmin.id)).status, 'DISABLED');
  assert.equal(await liveSessions(garageAdmin.id), 0);

  const [audit] = await audits('STAFF_DISABLED', garageAdmin.id);
  assert.equal(audit.actor_user_id, superAdmin.id);
  assert.equal(audit.actor_role_snapshot, 'SUPER_ADMIN');
  assert.deepEqual([audit.from_state, audit.to_state], ['ACTIVE', 'DISABLED']);
  assert.equal((await securityEvents('SESSION_REVOKED', superAdmin.id)).length, 1);
});

test('US-SA-02 AC1, EC-52: the super admin may disable even the last tech admin', async () => {
  await signInAs(request.agent(app), techAdmin);
  const client = await signedIn();
  await change(client, `${HOME}/${techAdmin.id}/disable`);
  assert.equal((await account(techAdmin.id)).status, 'DISABLED');
  assert.equal(await liveSessions(techAdmin.id), 0);
});

test('US-SA-02 AC1: re-enabling an admin account lets them sign in again, with no old session', async () => {
  const client = await signedIn();
  await change(client, `${HOME}/${garageAdmin.id}/disable`);
  const page = await change(client, `${HOME}/${garageAdmin.id}/enable`);
  assert.match(page, /Account re-enabled\. They can sign in again\./);
  assert.equal((await account(garageAdmin.id)).status, 'ACTIVE');
  assert.equal(await liveSessions(garageAdmin.id), 0);
  const [audit] = await audits('STAFF_ENABLED', garageAdmin.id);
  assert.equal(audit.actor_user_id, superAdmin.id);
});

test('US-SA-02 AC1: a password reset goes to their own address, ends the old password and their sessions', async () => {
  await signInAs(request.agent(app), techAdmin);
  const client = await signedIn();
  const page = await change(client, `${HOME}/${techAdmin.id}/password-reset`);
  assert.match(page, /Password reset sent\./);
  assert.equal(sent.length, 1);
  assert.equal(sent[0].to, emailOf(techAdmin));
  assert.equal((await account(techAdmin.id)).password_hash, null);
  assert.equal(await liveSessions(techAdmin.id), 0);
  assert.equal((await audits('PASSWORD_RESET_SENT', techAdmin.id)).length, 1);
  assert.equal((await securityEvents('PASSWORD_RESET_SENT', superAdmin.id)).length, 1);
});

test('US-SA-02 AC1: a change that does not fit the status is refused with a warning', async () => {
  const client = await signedIn();
  const page = await change(client, `${HOME}/${garageAdmin.id}/enable`);
  assert.match(page, /That account is not disabled, so nothing was changed\./);
  await change(client, `${HOME}/${garageAdmin.id}/disable`);
  const again = await change(client, `${HOME}/${garageAdmin.id}/password-reset`);
  assert.match(again, /That account is not active, so nothing was changed\./);
  assert.equal(sent.length, 0);
});

test('US-SA-02 AC2 [Sec], AD-08: no actions on technicians, customers or the super admin (403, logged)', async () => {
  const client = await signedIn();
  for (const target of [technician, customer, superAdmin]) {
    for (const action of ['disable', 'enable', 'password-reset']) {
      await client.post(`${HOME}/${target.id}/${action}`).expect(403);
    }
    assert.equal((await account(target.id)).status, 'ACTIVE');
  }
  assert.equal(sent.length, 0);
  assert.ok((await securityEvents('ACCESS_DENIED', superAdmin.id)).length >= 9);
});

test('US-SA-02 AC2 [Sec], AD-08: W-44 offers no booking, money or other account actions', async () => {
  const client = await signedIn();
  const { text } = await client.get(HOME).expect(200);
  const actions = [...text.matchAll(/<form method="post" action="([^"]+)"/g)].map((m) => m[1]);
  for (const action of actions) {
    assert.match(
      action,
      /^\/restore-access\/[0-9a-f-]{36}\/(disable|enable|password-reset)$|^\/logout$/,
    );
  }
  assert.doesNotMatch(text, /Refund|Settle|Cancel booking|Change role/);
  const nav = text.match(/<nav aria-label="Staff navigation">([\s\S]*?)<\/nav>/)[1];
  assert.deepEqual(
    [...nav.matchAll(/href="([^"]+)"/g)].map((m) => m[1]),
    ['/restore-access'],
  );
});

test('US-SA-03 AC2 [Sec]: nobody else can reset or disable the super admin', async () => {
  const client = await signedIn(techAdmin);
  await client.post(`/staff-accounts/${superAdmin.id}/password-reset`).expect(403);
  await client.post(`/staff-accounts/${superAdmin.id}/disable`).expect(403);
  const { status, password_hash: hashNow } = await account(superAdmin.id);
  assert.equal(status, 'ACTIVE');
  assert.notEqual(hashNow, null);
});

test('NFR-SEC-01 [Sec]: only the super admin can use W-44 (403 for other staff, logged)', async () => {
  for (const user of [techAdmin, garageAdmin, technician]) {
    const client = await signedIn(user);
    await client.get(HOME).expect(403);
    await client.post(`${HOME}/${garageAdmin.id}/disable`).expect(403);
    assert.ok((await securityEvents('ACCESS_DENIED', user.id)).length >= 2);
  }
  assert.equal((await account(garageAdmin.id)).status, 'ACTIVE');
});

test('NFR-SEC-01 [Sec]: W-44 needs a staff sign-in and is not on the customer portal', async () => {
  await request(app).get(HOME).set('Host', STAFF).expect(403);
  await request(app).get(HOME).set('Host', APP).expect(404);
});

test('NFR-SEC-03 [Sec]: a change without the CSRF token is refused', async () => {
  const client = await signedIn();
  const response = await client.agent
    .post(`${HOME}/${garageAdmin.id}/disable`)
    .set('Host', STAFF)
    .type('form')
    .send({});
  assert.equal(response.status, 403);
  assert.equal((await account(garageAdmin.id)).status, 'ACTIVE');
});

test('W-44: an ID that is not a UUID, or no such account, is a 404', async () => {
  const client = await signedIn();
  await client.post(`${HOME}/not-a-uuid/disable`).expect(404);
  await client.post(`${HOME}/${randomUUID()}/disable`).expect(404);
});
