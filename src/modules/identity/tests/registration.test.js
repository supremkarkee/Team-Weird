// US-AUTH-01 (Application user stories) against ERD §1–2, through the real app and
// the garage_test database. Emails are captured by an injected sendMail, so no mail
// server is needed. Every account these tests create has an email starting t28-.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { after, before, beforeEach, describe, test } from 'node:test';
import request from 'supertest';

process.env.APP_BASE_URL = 'http://app.localhost';
process.env.STAFF_BASE_URL = 'http://staff.localhost';
process.env.SESSION_SECRET ??= 'test-only-session-value';
process.env.NODE_ENV = 'development'; // plain-HTTP cookies for supertest

const { createApp } = await import('../../../app.js');
const { query, closePool } = await import('../../../shared/db.js');
const { MailError } = await import('../../../shared/mail.js');

const APP = 'app.localhost';
const VALID = {
  fullName: 'Test Customer',
  email: 't28-new@test.invalid',
  phoneNumber: '07700 900123',
  password: 'a-long-unusual-passphrase',
};

const sent = [];
let mailFails = false;
async function fakeSendMail(email) {
  if (mailFails) throw new MailError();
  sent.push(email);
}

async function removeTestAccounts() {
  const mine = `SELECT id FROM app_user WHERE email LIKE 't28-%'`;
  await query(`DELETE FROM email_token WHERE user_id IN (${mine})`);
  await query(`DELETE FROM customer_profile WHERE user_id IN (${mine})`);
  await query(`DELETE FROM app_user WHERE email LIKE 't28-%'`);
}

async function account(email) {
  const { rows } = await query(
    `SELECT u.id, u.role, u.status, u.password_hash, u.email_verified_at,
            p.full_name, p.phone_number
     FROM app_user u LEFT JOIN customer_profile p ON p.user_id = u.id
     WHERE u.email = $1`,
    [email],
  );
  return rows[0];
}

async function tokensFor(email) {
  const { rows } = await query(
    `SELECT t.token_hash, t.purpose, t.used_at,
            extract(epoch FROM t.expires_at - t.created_at)::int AS lifetime_seconds
     FROM email_token t JOIN app_user u ON u.id = t.user_id
     WHERE u.email = $1 ORDER BY t.created_at`,
    [email],
  );
  return rows;
}

function csrfFrom(html) {
  return html.match(/name="_csrf" value="([^"]+)"/)?.[1];
}

function tokenFrom(email) {
  return email.text.match(/verify-email\?token=([A-Za-z0-9_-]{43})/)?.[1];
}

async function post(agent, path, fields, formPath = '/signup') {
  const page = await agent.get(formPath).set('Host', APP);
  return agent
    .post(path)
    .set('Host', APP)
    .type('form')
    .send({ _csrf: csrfFrom(page.text), ...fields });
}

async function register(app, fields = VALID) {
  return post(request.agent(app), '/signup', fields);
}

/** Open the emailed link, then press "Verify my email", as a person would. */
async function verify(app, token) {
  const agent = request.agent(app);
  const page = await agent.get(`/verify-email?token=${token}`).set('Host', APP);
  return agent
    .post('/verify-email')
    .set('Host', APP)
    .type('form')
    .send({ _csrf: csrfFrom(page.text), token });
}

describe('US-AUTH-01 register as a customer', () => {
  let app;

  before(async () => {
    const { rows } = await query('SELECT current_database() AS name');
    assert.equal(rows[0].name, 'garage_test', 'Identity tests need the garage_test database');
  });

  beforeEach(async () => {
    // A new app for each test, so the NFR-SEC-05 rate limits start at zero (T-37.2)
    app = createApp({ sendMail: fakeSendMail });
    sent.length = 0;
    mailFails = false;
    await removeTestAccounts();
  });

  after(async () => {
    await removeTestAccounts();
    await closePool();
  });

  test('US-AUTH-01 AC1: registering creates an unverified customer and emails a verification link', async () => {
    const res = await register(app);
    assert.equal(res.status, 302);
    assert.equal(res.headers.location, '/signup/check-email');

    const user = await account(VALID.email);
    assert.equal(user.role, 'CUSTOMER');
    assert.equal(user.status, 'ACTIVE');
    assert.equal(user.email_verified_at, null);
    assert.equal(user.full_name, 'Test Customer');
    assert.equal(user.phone_number, '+447700900123'); // ERD §2: UK E.164
    assert.match(user.password_hash, /^\$argon2id\$/); // NFR-SEC-06
    assert.equal(user.password_hash.includes(VALID.password), false);

    assert.equal(sent.length, 1);
    assert.equal(sent[0].to, VALID.email);
    assert.equal(sent[0].subject, 'Verify your email address');
    assert.match(sent[0].text, /^http:\/\/app\.localhost\/verify-email\?token=[\w-]{43}$/m);
  });

  test('US-AUTH-01 AC1: the email address is stored in lower case without spaces', async () => {
    await register(app, { ...VALID, email: '  T28-New@Test.Invalid ' });
    assert.ok(await account('t28-new@test.invalid'));
  });

  test('US-AUTH-01 AC2: opening the link within 24 hours verifies the email', async () => {
    await register(app);
    const token = tokenFrom(sent[0]);

    const [stored] = await tokensFor(VALID.email);
    assert.equal(stored.purpose, 'EMAIL_VERIFICATION');
    assert.equal(stored.lifetime_seconds, 24 * 60 * 60); // AD-13: 24 hours

    const page = await request(app).get(`/verify-email?token=${token}`).set('Host', APP);
    assert.equal(page.status, 200);
    assert.match(page.text, /Verify my email/);
    assert.equal((await account(VALID.email)).email_verified_at, null); // opening alone changes nothing

    const res = await verify(app, token);
    assert.equal(res.status, 302);
    assert.equal(res.headers.location, '/verify-email/done');
    assert.notEqual((await account(VALID.email)).email_verified_at, null);

    const done = await request(app).get('/verify-email/done').set('Host', APP).expect(200);
    assert.match(done.text, /Your email is verified/);
    assert.match(done.text, /href="\/login"/);
  });

  test('US-AUTH-01 AC3: a password under 12 characters is refused with the reason', async () => {
    const res = await register(app, { ...VALID, password: 'short-pass1' });
    assert.equal(res.status, 400);
    assert.match(res.text, /Your password must be at least 12 characters/);
    assert.equal(await account(VALID.email), undefined);
    assert.equal(sent.length, 0);
  });

  test('US-AUTH-01 AC3: a commonly used password is refused with the reason', async () => {
    const res = await register(app, { ...VALID, password: 'Password1234' });
    assert.equal(res.status, 400);
    assert.match(res.text, /This password is too common/);
    assert.equal(await account(VALID.email), undefined);
  });

  test('US-AUTH-01: invalid details re-show the form with my values, never my password', async () => {
    const res = await register(app, { ...VALID, phoneNumber: '12345', password: 'short' });
    assert.equal(res.status, 400);
    assert.match(res.text, /Enter a UK phone number/);
    assert.match(res.text, /value="Test Customer"/);
    assert.equal(res.text.includes('value="short"'), false);
  });

  test('US-AUTH-01 AC4 [Sec]: an existing email gets the same page, and its owner is emailed', async () => {
    await register(app);
    const first = await account(VALID.email);
    sent.length = 0;

    const res = await register(app, {
      ...VALID,
      email: 'T28-NEW@test.invalid',
      fullName: 'Someone Else',
    });
    assert.equal(res.status, 302);
    assert.equal(res.headers.location, '/signup/check-email'); // same as a new email

    const again = await account(VALID.email);
    assert.equal(again.id, first.id);
    assert.equal(again.full_name, 'Test Customer'); // nothing changed
    assert.equal((await tokensFor(VALID.email)).length, 1); // no new link
    assert.equal(sent.length, 1);
    assert.equal(sent[0].to, VALID.email);
    assert.equal(sent[0].subject, 'You already have an account');
    assert.equal(tokenFrom(sent[0]), undefined);
  });

  test('US-AUTH-01 AC4 [Sec]: the "check your email" page does not depend on the address', async () => {
    const page = await request(app).get('/signup/check-email').set('Host', APP).expect(200);
    assert.match(page.text, /Check your email/);
    assert.equal(page.text.includes('t28-'), false);
  });

  test('US-AUTH-01 AC5 [Sec]: extra fields such as a role are ignored; the account is a customer', async () => {
    await register(app, {
      ...VALID,
      role: 'TECH_ADMIN',
      status: 'DISABLED',
      emailVerifiedAt: '2020-01-01',
      email_verified_at: '2020-01-01',
    });
    const user = await account(VALID.email);
    assert.equal(user.role, 'CUSTOMER');
    assert.equal(user.status, 'ACTIVE');
    assert.equal(user.email_verified_at, null);
  });

  test('US-AUTH-01 AC6 [Sec]: only a hash of the link is stored', async () => {
    await register(app);
    const token = tokenFrom(sent[0]);
    const [stored] = await tokensFor(VALID.email);
    assert.equal(stored.token_hash, createHash('sha256').update(token).digest('hex'));
    assert.notEqual(stored.token_hash, token);
  });

  test('US-AUTH-01 AC6 [Sec]: a used link no longer works', async () => {
    await register(app);
    const token = tokenFrom(sent[0]);
    assert.equal((await verify(app, token)).status, 302);

    const second = await verify(app, token);
    assert.equal(second.status, 400);
    assert.match(second.text, /expired or has already been used/);
  });

  test('US-AUTH-01 AC6 [Sec]: an expired link no longer works', async () => {
    await register(app);
    const token = tokenFrom(sent[0]);
    await query(
      `UPDATE email_token SET created_at = now() - interval '25 hours',
                              expires_at = now() - interval '1 hour'
       WHERE token_hash = $1`,
      [createHash('sha256').update(token).digest('hex')],
    );
    const res = await verify(app, token);
    assert.equal(res.status, 400);
    assert.equal((await account(VALID.email)).email_verified_at, null);
  });

  test('US-AUTH-01 AC6 [Sec]: a made-up or malformed link is refused', async () => {
    const made = 'A'.repeat(43);
    assert.equal((await verify(app, made)).status, 400);
    await request(app).get('/verify-email?token=nonsense').set('Host', APP).expect(400);
  });

  test('W-03: "Resend link" sends a new link and the old one stops working', async () => {
    await register(app);
    const oldToken = tokenFrom(sent[0]);
    sent.length = 0;

    const agent = request.agent(app);
    const res = await post(agent, '/verify-email/resend', { email: VALID.email });
    assert.equal(res.headers.location, '/signup/check-email');
    assert.equal(sent.length, 1);
    const newToken = tokenFrom(sent[0]);
    assert.notEqual(newToken, oldToken);

    assert.equal((await verify(app, oldToken)).status, 400);
    assert.equal((await verify(app, newToken)).status, 302);
  });

  test('W-03 [Sec]: "Resend link" gives the same page for unknown or verified emails and sends nothing', async () => {
    const agent = request.agent(app);
    const res = await post(agent, '/verify-email/resend', { email: 't28-nobody@test.invalid' });
    assert.equal(res.headers.location, '/signup/check-email');

    await register(app);
    await verify(app, tokenFrom(sent[0]));
    sent.length = 0;
    const verified = await post(agent, '/verify-email/resend', { email: VALID.email });
    assert.equal(verified.headers.location, '/signup/check-email');
    assert.equal(sent.length, 0);
  });

  test('US-AUTH-01 AC4 [Sec]: if the email cannot be sent, the page is still the same', async () => {
    mailFails = true;
    const res = await register(app);
    assert.equal(res.headers.location, '/signup/check-email');
    assert.ok(await account(VALID.email)); // they can use "Resend link" later
  });

  test('NFR-SEC-08 [Sec]: registering without the CSRF token is refused', async () => {
    await request(app).post('/signup').set('Host', APP).type('form').send(VALID).expect(403);
    assert.equal(await account(VALID.email), undefined);
  });

  test('NFR-SEC-03 [Sec]: a name containing <script> is shown as text', async () => {
    const res = await register(app, {
      ...VALID,
      fullName: '<script>alert(1)</script>',
      password: 'short',
    });
    assert.match(res.text, /&lt;script&gt;alert\(1\)&lt;\/script&gt;/);
    assert.doesNotMatch(res.text, /<script>alert\(1\)<\/script>/);
  });

  test('NFR-SEC-01 [Sec]: registration is only on the customer portal', async () => {
    await request(app).get('/signup').set('Host', 'staff.localhost').expect(404);
    await request(app).get('/verify-email').set('Host', 'staff.localhost').expect(404);
  });
});
