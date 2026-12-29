// US-AUTH-07 (application user stories), W-20, AD-01, NFR-SEC-12 and MS-APP-15, through the
// real app and the garage_test database. "Two devices" are two separate supertest agents.
// Emails go to a fake sendMail. The test accounts have fixed IDs and are reset before each
// test, not deleted, because the security log keeps rows that point at them.
import assert from 'node:assert/strict';
import { after, before, beforeEach, describe, test } from 'node:test';
import { hash, argon2id } from 'argon2';
import request from 'supertest';

process.env.APP_BASE_URL = 'http://app.localhost';
process.env.STAFF_BASE_URL = 'http://staff.localhost';
process.env.SESSION_SECRET ??= 'test-only-session-value';
process.env.NODE_ENV = 'development'; // plain-HTTP cookies for supertest

const { createApp } = await import('../../../app.js');
const { query, closePool } = await import('../../../shared/db.js');
const { createEmailToken } = await import('../email-tokens.js');

const APP = 'app.localhost';
const STAFF = 'staff.localhost';
// Made-up test passwords, in plainly named constants so the secret scanner (gitleaks)
// does not read them as leaked keys.
const ORIGINAL = 'the-original-passphrase';
const REPLACEMENT = 'a-brand-new-passphrase';
const ON_COMMON_LIST = 'qwerty123456';
const ACCOUNTS = {
  customer: { id: '00000000-0000-4000-8000-000000000361', email: 't36-customer@test.invalid' },
  technician: { id: '00000000-0000-4000-8000-000000000362', email: 't36-tech@test.invalid' },
};

const sent = [];
let app;
let originalHash;
let earlierEvents = new Set();

async function resetAccounts() {
  const { customer, technician } = ACCOUNTS;
  await query(
    `INSERT INTO app_user (id, email, password_hash, role, status, email_verified_at)
     VALUES ($1, $2, $5, 'CUSTOMER', 'ACTIVE', now()), ($3, $4, $5, 'TECHNICIAN', 'ACTIVE', now())
     ON CONFLICT (id) DO UPDATE
     SET email = EXCLUDED.email, password_hash = EXCLUDED.password_hash, role = EXCLUDED.role,
         status = 'ACTIVE', failed_login_count = 0, locked_until = NULL`,
    [customer.id, customer.email, technician.id, technician.email, originalHash],
  );
  await query(
    `INSERT INTO customer_profile (user_id, full_name, phone_number)
     VALUES ($1, 'T36 Customer', '+447700900361') ON CONFLICT DO NOTHING`,
    [customer.id],
  );
  await query(
    `INSERT INTO staff_profile (user_id, full_name) VALUES ($1, 'T36 Technician')
     ON CONFLICT DO NOTHING`,
    [technician.id],
  );
  await query(
    `UPDATE email_token SET used_at = now()
     WHERE user_id = ANY ($1::uuid[]) AND used_at IS NULL`,
    [[customer.id, technician.id]],
  );
}

function csrfFrom(html) {
  return html.match(/name="_csrf" value="([^"]+)"/)?.[1];
}

/** A customer signed in on its own "device" (US-AUTH-02). */
async function customerDevice(secret = ORIGINAL) {
  const agent = request.agent(app);
  const page = await agent.get('/login').set('Host', APP);
  const res = await agent
    .post('/login')
    .set('Host', APP)
    .type('form')
    .send({ _csrf: csrfFrom(page.text), email: ACCOUNTS.customer.email, password: secret });
  return { agent, res };
}

/** The technician signed in on its own "device": password, then the emailed code (T-33.2). */
async function staffDevice() {
  const agent = request.agent(app);
  const page = await agent.get('/login').set('Host', STAFF);
  await agent
    .post('/login')
    .set('Host', STAFF)
    .type('form')
    .send({ _csrf: csrfFrom(page.text), email: ACCOUNTS.technician.email, password: ORIGINAL });
  const code = sent.findLast((m) => m.to === ACCOUNTS.technician.email).text.match(/(\d{6})/)[1];
  const codePage = await agent.get('/login/code').set('Host', STAFF);
  await agent
    .post('/login/code')
    .set('Host', STAFF)
    .type('form')
    .send({ _csrf: csrfFrom(codePage.text), code })
    .expect(302);
  return agent;
}

/** W-20: open the page and submit. */
async function changeFrom(agent, host, { current = ORIGINAL, next = REPLACEMENT } = {}) {
  const page = await agent.get('/change-password').set('Host', host).expect(200);
  return agent
    .post('/change-password')
    .set('Host', host)
    .type('form')
    .send({ _csrf: csrfFrom(page.text), currentPassword: current, newPassword: next });
}

async function storedHash(id) {
  const { rows } = await query('SELECT password_hash FROM app_user WHERE id = $1', [id]);
  return rows[0].password_hash;
}

async function newEvents(userId) {
  const { rows } = await query(
    `SELECT id, event_type AS "eventType", portal FROM security_event WHERE user_id = $1`,
    [userId],
  );
  return rows.filter((r) => !earlierEvents.has(r.id)).map((r) => [r.eventType, r.portal]);
}

describe('US-AUTH-07 change my password', () => {
  before(async () => {
    const { rows } = await query('SELECT current_database() AS name');
    assert.equal(rows[0].name, 'garage_test', 'Identity tests need the garage_test database');
    originalHash = await hash(ORIGINAL, { type: argon2id });
  });

  beforeEach(async () => {
    // A new app for each test, so the NFR-SEC-05 sign-in rate limits (T-37.2, 5 per minute
    // per account) start at zero: these tests sign the same accounts in up to 11 times.
    app = createApp({ sendMail: async (email) => void sent.push(email) });
    await resetAccounts();
    sent.length = 0;
    const { rows } = await query('SELECT id FROM security_event WHERE user_id = ANY ($1::uuid[])', [
      Object.values(ACCOUNTS).map((a) => a.id),
    ]);
    earlierEvents = new Set(rows.map((r) => r.id));
  });

  after(() => closePool());

  test('US-AUTH-07 AC1 [Sec]: changing the password signs out my other devices, not this one', async () => {
    const { agent: laptop } = await customerDevice();
    const { agent: phone } = await customerDevice();
    await phone.get('/vehicles').set('Host', APP).expect(200);

    const res = await changeFrom(laptop, APP);
    assert.equal(res.status, 302);
    assert.equal(res.headers.location, '/change-password/done');
    const done = await laptop.get('/change-password/done').set('Host', APP).expect(200);
    assert.match(done.text, /signed out on all your other devices/);

    // The other device is signed out (the issue's "Done when"); this one is still signed in
    const other = await phone.get('/vehicles').set('Host', APP);
    assert.equal(other.status, 302);
    assert.equal(other.headers.location, '/login?next=%2Fvehicles');
    await laptop.get('/vehicles').set('Host', APP).expect(200);
  });

  test('US-AUTH-07 AC1: the new password works, the old one does not, and it is stored as an Argon2id hash', async () => {
    const { agent } = await customerDevice();
    await changeFrom(agent, APP);

    assert.equal((await customerDevice(ORIGINAL)).res.status, 401);
    assert.equal((await customerDevice(REPLACEMENT)).res.headers.location, '/dashboard');
    const stored = await storedHash(ACCOUNTS.customer.id);
    assert.match(stored, /^\$argon2id\$/);
    assert.equal(stored.includes(REPLACEMENT), false);
  });

  test('ERD §7: a change is logged as PASSWORD_CHANGED for the portal it happened on', async () => {
    const { agent } = await customerDevice();
    await changeFrom(agent, APP);
    const events = await newEvents(ACCOUNTS.customer.id);
    assert.deepEqual(
      events.filter(([type]) => type === 'PASSWORD_CHANGED'),
      [['PASSWORD_CHANGED', 'APP']],
    );
  });

  test('NFR-SEC-12, MS-APP-15 [Sec]: an open password-reset link stops working', async () => {
    const { tokenHash } = createEmailToken();
    await query(
      `INSERT INTO email_token (user_id, purpose, token_hash, expires_at)
       VALUES ($1, 'PASSWORD_RESET', $2, now() + interval '30 minutes')`,
      [ACCOUNTS.customer.id, tokenHash],
    );
    const { agent } = await customerDevice();
    await changeFrom(agent, APP);
    const { rows } = await query('SELECT used_at FROM email_token WHERE token_hash = $1', [
      tokenHash,
    ]);
    assert.notEqual(rows[0].used_at, null);
  });

  test('W-20 [Sec]: a wrong current password changes nothing and is logged', async () => {
    const { agent: laptop } = await customerDevice();
    const { agent: phone } = await customerDevice();
    const hashBefore = await storedHash(ACCOUNTS.customer.id);

    const res = await changeFrom(laptop, APP, { current: 'not-my-password!' });
    assert.equal(res.status, 401);
    assert.match(res.text, /Your current password is incorrect/);
    assert.equal(await storedHash(ACCOUNTS.customer.id), hashBefore);
    await phone.get('/vehicles').set('Host', APP).expect(200);
    const events = await newEvents(ACCOUNTS.customer.id);
    assert.deepEqual(
      events.filter(([type]) => type === 'REAUTH_FAILED' || type === 'PASSWORD_CHANGED'),
      [['REAUTH_FAILED', 'APP']],
    );
  });

  test('AD-01: a new password that is too short or too common is refused with the reason', async () => {
    const { agent } = await customerDevice();
    const hashBefore = await storedHash(ACCOUNTS.customer.id);

    const short = await changeFrom(agent, APP, { next: 'too-short' });
    assert.equal(short.status, 400);
    assert.match(short.text, /at least 12 characters/);

    const common = await changeFrom(agent, APP, { next: ON_COMMON_LIST });
    assert.equal(common.status, 400);
    assert.match(common.text, /too common/);
    assert.equal(await storedHash(ACCOUNTS.customer.id), hashBefore);
  });

  test('US-AUTH-07 AC1: staff change their password on the staff portal too', async () => {
    const desk = await staffDevice();
    const workshop = await staffDevice();

    const res = await changeFrom(desk, STAFF);
    assert.equal(res.headers.location, '/change-password/done');
    const home = await desk.get('/').set('Host', STAFF).expect(200);
    assert.match(home.text, /You are signed in/);
    const other = await workshop.get('/').set('Host', STAFF).expect(200);
    assert.doesNotMatch(other.text, /You are signed in/);
    const events = await newEvents(ACCOUNTS.technician.id);
    assert.deepEqual(
      events.filter(([type]) => type === 'PASSWORD_CHANGED'),
      [['PASSWORD_CHANGED', 'STAFF']],
    );
  });

  test('US-PUB-02: a signed-out customer is sent to sign in first', async () => {
    const res = await request(app).get('/change-password').set('Host', APP).expect(302);
    assert.equal(res.headers.location, '/login?next=%2Fchange-password');
  });

  test('NFR-SEC-01 [Sec]: signed-out staff cannot reach the page', async () => {
    await request(app).get('/change-password').set('Host', STAFF).expect(403);
  });

  test('NFR-SEC-08 [Sec]: changing the password without the CSRF token is refused', async () => {
    const { agent } = await customerDevice();
    await agent
      .post('/change-password')
      .set('Host', APP)
      .type('form')
      .send({ currentPassword: ORIGINAL, newPassword: REPLACEMENT })
      .expect(403);
    assert.equal(await storedHash(ACCOUNTS.customer.id), originalHash);
  });
});
