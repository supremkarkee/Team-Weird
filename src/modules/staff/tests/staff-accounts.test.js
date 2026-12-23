// T-51.3: US-STF-01 to US-STF-04, W-39, W-40, AD-07 and MS-APP-09, against ERD §1 and §7,
// through the real app on a schema of the test's own on garage_test. Emails are caught by
// an injected sendMail. Each refusal named in the issue has its own test.
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { after, beforeEach, test } from 'node:test';
import request from 'supertest';
import { signInAs } from '../../../../tests/helpers/sign-in-as.js';
import { createOwnSchema } from '../../bookings/tests/helpers/own-schema.js';

process.env.NODE_ENV = 'development'; // plain-HTTP cookies for supertest
const own = await createOwnSchema('t51', [
  'app_user',
  'staff_profile',
  'customer_profile',
  'session',
  'security_event',
  'audit_event',
  'email_token',
  'booking', // T-52.3: disabling a technician looks for their future bookings (BR-34)
]);
const { pool } = await import('../../../shared/db.js');
const { createApp } = await import('../../../app.js');
const { MailError } = await import('../../../shared/mail.js');
const service = await import('../accounts-service.js');

const STAFF = new URL(process.env.STAFF_BASE_URL).host;
const APP = new URL(process.env.APP_BASE_URL).host;
const NEW_PASSWORD = 'a-brand-new-long-passphrase';
const HOME = '/staff-accounts';

const techAdmin = { id: randomUUID(), role: 'TECH_ADMIN' };
const otherTechAdmin = { id: randomUUID(), role: 'TECH_ADMIN' };
const technician = { id: randomUUID(), role: 'TECHNICIAN' };
const garageAdmin = { id: randomUUID(), role: 'GARAGE_ADMIN' };
const superAdmin = { id: randomUUID(), role: 'SUPER_ADMIN' };
const customer = { id: randomUUID(), role: 'CUSTOMER' };

const sent = [];
let mailFails = false;
async function fakeSendMail(email) {
  if (mailFails) throw new MailError();
  sent.push(email);
}
const app = createApp({ sendMail: fakeSendMail });

after(async () => {
  await pool.end();
  await own.drop();
});

beforeEach(async () => {
  sent.length = 0;
  mailFails = false;
  await pool.query(
    'TRUNCATE app_user, staff_profile, customer_profile, session, security_event, audit_event, email_token',
  );
  // An unusable placeholder hash: these tests never sign in with a password
  for (const user of [techAdmin, otherTechAdmin, technician, garageAdmin, superAdmin, customer]) {
    await addAccount(user);
  }
});

async function addAccount({ id, role }, status = 'ACTIVE') {
  await pool.query(
    `INSERT INTO app_user (id, email, password_hash, role, status, email_verified_at)
     VALUES ($1, $2, 'not-a-real-hash', $3, $4, now())`,
    [id, `${id}@test.invalid`, role, status],
  );
  if (role === 'CUSTOMER') {
    await pool.query(
      `INSERT INTO customer_profile (user_id, full_name, phone_number)
       VALUES ($1, 'Test Customer', '+447700900123')`,
      [id],
    );
  } else {
    await pool.query('INSERT INTO staff_profile (user_id, full_name) VALUES ($1, $2)', [
      id,
      `Test ${role}`,
    ]);
  }
}

const csrfFrom = (html) => html.match(/name="_csrf"\s+value="([^"]+)"/)?.[1];

/** A signed-in staff agent with its CSRF token. */
async function signedIn(user = techAdmin) {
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

/** A W-39 change; the flash message is on the page it redirects to. */
async function change(client, path, body) {
  const response = await client.post(path, body);
  assert.equal(response.status, 303, `${path} should redirect`);
  assert.equal(response.headers.location, HOME);
  return (await client.get(HOME).expect(200)).text;
}

async function user(id) {
  const { rows } = await pool.query(
    'SELECT role, status, password_hash, failed_login_count, locked_until FROM app_user WHERE id = $1',
    [id],
  );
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
    `SELECT actor_user_id, actor_role_snapshot, entity_type, from_state, to_state, details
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

/** W-06 on the staff portal: open the link, then set a new password. */
async function setStaffPassword(token) {
  const agent = request.agent(app);
  const page = await agent.get(`/reset-password?token=${token}`).set('Host', STAFF).expect(200);
  return agent
    .post('/reset-password')
    .set('Host', STAFF)
    .type('form')
    .send({ _csrf: csrfFrom(page.text), token, password: NEW_PASSWORD });
}

const tokenFrom = (email, path) =>
  email.text.match(new RegExp(`${path}\\?token=([A-Za-z0-9_-]{43})`))?.[1];

// ---------------------------------------------------------------- W-39 and access

test('W-39: the tech admin sees every staff account, with their own row locked', async () => {
  const client = await signedIn();
  const page = (await client.get(HOME).expect(200)).text;
  for (const role of ['Technician', 'Garage admin', 'Tech admin'])
    assert.match(page, new RegExp(role));
  assert.match(page, /This is your account/);
  assert.doesNotMatch(
    page,
    new RegExp(`/staff-accounts/${techAdmin.id}/`),
    'no actions on own row',
  );
  assert.doesNotMatch(page, new RegExp(superAdmin.id), 'the super admin is not listed');
  assert.doesNotMatch(page, new RegExp(customer.id), 'customers are not listed');
});

test('NFR-SEC-01 [Sec]: a non-tech-admin is refused with a 403 and it is logged', async () => {
  for (const user of [garageAdmin, technician]) {
    const client = await signedIn(user);
    await client.get(HOME).expect(403);
    await client.post(`${HOME}/${otherTechAdmin.id}/disable`).expect(403);
    assert.ok((await securityEvents('ACCESS_DENIED', user.id)).length >= 2);
  }
  assert.equal((await user(otherTechAdmin.id)).status, 'ACTIVE');
});

test('NFR-SEC-01 [Sec]: staff accounts are not on the customer portal', async () => {
  await request(app).get(HOME).set('Host', APP).expect(404);
});

test('NFR-SEC-03 [Sec]: a change without the CSRF token is refused', async () => {
  const client = await signedIn();
  const response = await client.agent
    .post(`${HOME}/${technician.id}/disable`)
    .set('Host', STAFF)
    .type('form')
    .send({});
  assert.equal(response.status, 403);
  assert.equal((await user(technician.id)).status, 'ACTIVE');
});

test('W-39: an ID that is not a UUID is a 404', async () => {
  const client = await signedIn();
  await client.post(`${HOME}/not-a-uuid/disable`).expect(404);
  await client.post(`${HOME}/${randomUUID()}/disable`).expect(404);
});

// ---------------------------------------------------------------- US-STF-01 create

test('US-STF-01 AC1: creating a staff account sends an activation link on the staff portal', async () => {
  const client = await signedIn();
  const response = await client.post(HOME, {
    fullName: '  Sam Mechanic ',
    email: 'Sam.Mechanic@Test.Invalid',
    role: 'TECHNICIAN',
  });
  assert.equal(response.status, 303);
  assert.match((await client.get(HOME)).text, /Activation email sent/);

  const { rows } = await pool.query(
    `SELECT u.id, u.role, u.status, u.password_hash, p.full_name, p.created_by
     FROM app_user u JOIN staff_profile p ON p.user_id = u.id WHERE u.email = $1`,
    ['sam.mechanic@test.invalid'],
  );
  assert.equal(rows.length, 1);
  assert.equal(rows[0].role, 'TECHNICIAN');
  assert.equal(rows[0].password_hash, null, 'the tech admin never sets a password');
  assert.equal(rows[0].full_name, 'Sam Mechanic');
  assert.equal(rows[0].created_by, techAdmin.id);

  assert.equal(sent.length, 1);
  assert.equal(sent[0].to, 'sam.mechanic@test.invalid');
  assert.ok(sent[0].text.includes(`${process.env.STAFF_BASE_URL}/activate?token=`));

  const [audit] = await audits('STAFF_CREATED', rows[0].id);
  assert.equal(audit.actor_user_id, techAdmin.id);
  assert.deepEqual(audit.details, { role: 'TECHNICIAN' });
});

test('US-STF-01 AC2 [Sec]: SUPER_ADMIN or SUPPORT cannot be created (403, logged)', async () => {
  const client = await signedIn();
  for (const role of ['SUPER_ADMIN', 'SUPPORT']) {
    await client
      .post(HOME, { fullName: 'Not Allowed', email: `${role}@test.invalid`, role })
      .expect(403);
  }
  assert.equal((await securityEvents('ACCESS_DENIED', techAdmin.id)).length, 2);
  const { rows } = await pool.query("SELECT 1 FROM app_user WHERE email LIKE 'su%@test.invalid'");
  assert.equal(rows.length, 0);
  assert.equal(sent.length, 0);
});

test('W-40: a bad form or an email already in use shows the errors and creates nothing', async () => {
  const client = await signedIn();
  const bad = await client.post(HOME, { fullName: 'A', email: 'not-an-email', role: 'CUSTOMER' });
  assert.equal(bad.status, 400);
  assert.match(bad.text, /Enter their full name/);
  assert.match(bad.text, /Enter a valid email address/);
  assert.match(bad.text, /Choose Technician, Garage admin or Tech admin/);

  const taken = await client.post(HOME, {
    fullName: 'Copy Cat',
    email: `${technician.id}@TEST.invalid`,
    role: 'TECHNICIAN',
  });
  assert.equal(taken.status, 400);
  assert.match(taken.text, /An account already uses this email address/);
  assert.equal(sent.length, 0);
});

test('US-STF-01: the account is kept if the activation email fails, and W-39 says so', async () => {
  mailFails = true;
  const client = await signedIn();
  await client
    .post(HOME, { fullName: 'Mail Fails', email: 'mail.fails@test.invalid', role: 'GARAGE_ADMIN' })
    .expect(303);
  assert.match((await client.get(HOME)).text, /activation email could not be sent/);
});

// ---------------------------------------------------------------- US-STF-02 disable

test('US-STF-02 AC1: disabling ends every session; re-enabling lets them back', async () => {
  const victim = await signedIn(technician);
  const client = await signedIn();
  assert.equal(await liveSessions(technician.id), 1);

  const page = await change(client, `${HOME}/${technician.id}/disable`);
  assert.match(page, /Account disabled/);
  assert.equal((await user(technician.id)).status, 'DISABLED');
  assert.equal(await liveSessions(technician.id), 0);
  // The old session no longer works
  const stale = await victim.get('/change-password');
  assert.notEqual(stale.status, 200);

  const [audit] = await audits('STAFF_DISABLED', technician.id);
  assert.equal(audit.from_state, 'ACTIVE');
  assert.equal(audit.to_state, 'DISABLED');
  assert.equal(audit.actor_user_id, techAdmin.id);
  assert.deepEqual(await securityEvents('SESSION_REVOKED', techAdmin.id), [{ portal: 'STAFF' }]);

  assert.match(await change(client, `${HOME}/${technician.id}/enable`), /Account re-enabled/);
  assert.equal((await user(technician.id)).status, 'ACTIVE');
  assert.equal((await audits('STAFF_ENABLED', technician.id)).length, 1);
});

test('US-STF-02, AD-07 [Sec]: the tech admin cannot disable their own account (403, logged)', async () => {
  const client = await signedIn();
  await client.post(`${HOME}/${techAdmin.id}/disable`).expect(403);
  assert.equal((await user(techAdmin.id)).status, 'ACTIVE');
  assert.equal((await securityEvents('ACCESS_DENIED', techAdmin.id)).length, 1);
});

test('US-STF-02 [Sec]: the super admin, SUPPORT and customers are not managed here (403)', async () => {
  const support = { id: randomUUID(), role: 'SUPPORT' };
  await addAccount(support);
  const client = await signedIn();
  for (const target of [superAdmin, support, customer]) {
    await client.post(`${HOME}/${target.id}/disable`).expect(403);
    await client.post(`${HOME}/${target.id}/role`, { role: 'TECHNICIAN' }).expect(403);
    assert.equal((await user(target.id)).status, 'ACTIVE');
  }
});

test('US-STF-02, AD-07: the last active tech admin cannot be disabled (409)', async () => {
  // Only reachable when the actor is not itself an active tech admin (for example a
  // future super admin screen), so the service is called directly.
  await pool.query("UPDATE app_user SET status = 'DISABLED' WHERE id = $1", [techAdmin.id]);
  await assert.rejects(
    service.disableStaff(otherTechAdmin.id, techAdmin, {}),
    (error) => error.status === 409 && error.message === service.REFUSED.LAST_TECH_ADMIN,
  );
  await assert.rejects(
    service.changeStaffRole(otherTechAdmin.id, 'TECHNICIAN', techAdmin, {}),
    (error) => error.status === 409 && error.message === service.REFUSED.LAST_TECH_ADMIN,
  );
  const target = await user(otherTechAdmin.id);
  assert.equal(target.status, 'ACTIVE');
  assert.equal(target.role, 'TECH_ADMIN');
});

test('US-STF-02: another tech admin can be disabled while one stays active', async () => {
  const client = await signedIn();
  await change(client, `${HOME}/${otherTechAdmin.id}/disable`);
  assert.equal((await user(otherTechAdmin.id)).status, 'DISABLED');
  // W-39 now explains why the one left has no Disable button (their own row anyway)
  const page = (await client.get(HOME)).text;
  assert.match(page, /This is your account/);
});

test('US-STF-02: disabling twice or enabling an active account changes nothing', async () => {
  const client = await signedIn();
  assert.match(await change(client, `${HOME}/${technician.id}/enable`), /not disabled/);
  await change(client, `${HOME}/${technician.id}/disable`);
  assert.match(await change(client, `${HOME}/${technician.id}/disable`), /not active/);
  assert.equal((await audits('STAFF_DISABLED', technician.id)).length, 1);
});

// ---------------------------------------------------------------- US-STF-03 role

test('US-STF-03 AC1: a role change ends their sessions and is audited from and to', async () => {
  await signedIn(garageAdmin);
  const client = await signedIn();
  assert.match(
    await change(client, `${HOME}/${garageAdmin.id}/role`, { role: 'TECHNICIAN' }),
    /Role changed/,
  );
  assert.equal((await user(garageAdmin.id)).role, 'TECHNICIAN');
  assert.equal(await liveSessions(garageAdmin.id), 0);
  const [audit] = await audits('STAFF_ROLE_CHANGED', garageAdmin.id);
  assert.deepEqual(audit.details, { role: { from: 'GARAGE_ADMIN', to: 'TECHNICIAN' } });
  assert.equal((await securityEvents('SESSION_REVOKED', techAdmin.id)).length, 1);
});

test('US-STF-03 AC3, MS-APP-09 [Sec]: SUPER_ADMIN or SUPPORT as the new role is refused (403)', async () => {
  const client = await signedIn();
  for (const role of ['SUPER_ADMIN', 'SUPPORT']) {
    await client.post(`${HOME}/${technician.id}/role`, { role }).expect(403);
  }
  assert.equal((await user(technician.id)).role, 'TECHNICIAN');
  assert.equal((await securityEvents('ACCESS_DENIED', techAdmin.id)).length, 2);
});

test('US-STF-03, MS-APP-09 [Sec]: the tech admin cannot change their own role (403, logged)', async () => {
  const client = await signedIn();
  await client.post(`${HOME}/${techAdmin.id}/role`, { role: 'GARAGE_ADMIN' }).expect(403);
  assert.equal((await user(techAdmin.id)).role, 'TECH_ADMIN');
  assert.equal((await securityEvents('ACCESS_DENIED', techAdmin.id)).length, 1);
});

test('US-STF-03: an unknown or unchanged role changes nothing', async () => {
  const client = await signedIn();
  assert.match(
    await change(client, `${HOME}/${technician.id}/role`, { role: 'CUSTOMER' }),
    /Choose Technician, Garage admin or Tech admin/,
  );
  assert.match(
    await change(client, `${HOME}/${technician.id}/role`, { role: 'TECHNICIAN' }),
    /already have that role/,
  );
  assert.equal((await audits('STAFF_ROLE_CHANGED', technician.id)).length, 0);
});

// ---------------------------------------------------------------- US-STF-04 reset

test('US-STF-04 AC1: a reset ends the old password and sessions, and the link works once', async () => {
  await signedIn(technician);
  await pool.query(
    "UPDATE app_user SET failed_login_count = 5, locked_until = now() + interval '15 minutes' WHERE id = $1",
    [technician.id],
  );
  const client = await signedIn();
  assert.match(
    await change(client, `${HOME}/${technician.id}/password-reset`),
    /Password reset sent/,
  );

  assert.equal((await user(technician.id)).password_hash, null, 'the old password stops working');
  assert.equal(await liveSessions(technician.id), 0);

  const [audit] = await audits('PASSWORD_RESET_SENT', technician.id);
  assert.equal(audit.actor_user_id, techAdmin.id);
  assert.equal(audit.entity_type, 'USER');
  assert.deepEqual(await securityEvents('PASSWORD_RESET_SENT', techAdmin.id), [
    { portal: 'STAFF' },
  ]);

  assert.equal(sent.length, 1);
  assert.equal(sent[0].to, `${technician.id}@test.invalid`);
  const token = tokenFrom(sent[0], `${process.env.STAFF_BASE_URL}/reset-password`);
  assert.ok(token, 'the link is on the staff portal');
  const { rows } = await pool.query(
    `SELECT extract(epoch FROM expires_at - created_at)::int AS seconds FROM email_token
     WHERE user_id = $1 AND purpose = 'PASSWORD_RESET'`,
    [technician.id],
  );
  assert.equal(rows[0].seconds, 30 * 60);

  // W-06 on the staff portal: set a new password; EC-34: the lockout is cleared
  const agent = request.agent(app);
  const page = await agent.get(`/reset-password?token=${token}`).set('Host', STAFF).expect(200);
  const done = await agent
    .post('/reset-password')
    .set('Host', STAFF)
    .type('form')
    .send({ _csrf: csrfFrom(page.text), token, password: NEW_PASSWORD });
  assert.equal(done.status, 302);
  const reset = await user(technician.id);
  assert.notEqual(reset.password_hash, null);
  assert.equal(reset.failed_login_count, 0);
  assert.equal(reset.locked_until, null);

  // The link works once: the form still opens (mail scanners open links), but it is refused
  const again = await setStaffPassword(token);
  assert.equal(again.status, 400);
  assert.match(again.text, /Ask the tech admin to send you a new link/);
});

test('US-STF-04, EC-36: a new reset link cancels the older one', async () => {
  const client = await signedIn();
  await change(client, `${HOME}/${technician.id}/password-reset`);
  await change(client, `${HOME}/${technician.id}/password-reset`);
  const [first, second] = sent.map((email) =>
    tokenFrom(email, `${process.env.STAFF_BASE_URL}/reset-password`),
  );
  const old = await setStaffPassword(first);
  assert.equal(old.status, 400);
  assert.match(old.text, /Ask the tech admin to send you a new link/);
  await request(app).get(`/reset-password?token=${second}`).set('Host', STAFF).expect(200);
});

test('US-STF-04 AC2 [Sec]: the super admin cannot be reset (403, logged)', async () => {
  const client = await signedIn();
  await client.post(`${HOME}/${superAdmin.id}/password-reset`).expect(403);
  assert.notEqual((await user(superAdmin.id)).password_hash, null);
  assert.equal(sent.length, 0);
  assert.equal((await securityEvents('ACCESS_DENIED', techAdmin.id)).length, 1);
  assert.equal((await securityEvents('PASSWORD_RESET_SENT', techAdmin.id)).length, 0);
});

test('US-STF-04, MS-APP-09 [Sec]: the tech admin cannot reset their own password here (403)', async () => {
  const client = await signedIn();
  await client.post(`${HOME}/${techAdmin.id}/password-reset`).expect(403);
  assert.notEqual((await user(techAdmin.id)).password_hash, null);
  assert.equal(sent.length, 0);
});

test('US-STF-04: a disabled account is not reset (409)', async () => {
  const client = await signedIn();
  await change(client, `${HOME}/${technician.id}/disable`);
  assert.match(await change(client, `${HOME}/${technician.id}/password-reset`), /not active/);
  assert.notEqual((await user(technician.id)).password_hash, null);
  assert.equal(sent.length, 0);
});

test('US-STF-04: a customer can be reset, with the link on the customer portal', async () => {
  await service.sendStaffPasswordReset(customer.id, techAdmin, { sendMail: fakeSendMail });
  assert.equal((await user(customer.id)).password_hash, null);
  const token = tokenFrom(sent[0], `${process.env.APP_BASE_URL}/reset-password`);
  assert.ok(token, 'the link is on the customer portal');
});

test('NFR-SEC-01 [Sec]: each portal accepts only its own accounts reset links', async () => {
  await service.sendStaffPasswordReset(customer.id, techAdmin, { sendMail: fakeSendMail });
  await service.sendStaffPasswordReset(technician.id, techAdmin, { sendMail: fakeSendMail });
  const customerToken = tokenFrom(sent[0], `${process.env.APP_BASE_URL}/reset-password`);
  const staffToken = tokenFrom(sent[1], `${process.env.STAFF_BASE_URL}/reset-password`);

  for (const [token, host] of [
    [customerToken, STAFF],
    [staffToken, APP],
  ]) {
    const agent = request.agent(app);
    const page = await agent.get(`/reset-password?token=${token}`).set('Host', host);
    const csrf = csrfFrom(page.text) ?? '';
    const response = await agent
      .post('/reset-password')
      .set('Host', host)
      .type('form')
      .send({ _csrf: csrf, token, password: NEW_PASSWORD });
    assert.notEqual(response.status, 302, `a link for the other portal is refused on ${host}`);
  }
  assert.equal((await user(customer.id)).password_hash, null);
  assert.equal((await user(technician.id)).password_hash, null);
});

test('US-STF-04: if the email fails the reset still stands and W-39 says to try again', async () => {
  mailFails = true;
  const client = await signedIn();
  assert.match(
    await change(client, `${HOME}/${technician.id}/password-reset`),
    /reset email could not be sent/,
  );
  assert.equal((await user(technician.id)).password_hash, null);
});
