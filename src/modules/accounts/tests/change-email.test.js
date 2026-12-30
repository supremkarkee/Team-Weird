// US-ACC-02 (Application user stories), W-19, EC-45, against ERD §1 and §7, through the real
// app and the garage_test database. Emails go to a fake sendMail. The test accounts have
// fixed IDs and are reset before each test, not deleted, because the security log keeps
// rows that point at them (ERD §7: append-only). Each test gets a new app.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { after, before, beforeEach, describe, test } from 'node:test';
import { hash, argon2id } from 'argon2';
import request from 'supertest';
import { signInAs } from '../../../../tests/helpers/sign-in-as.js';

process.env.APP_BASE_URL = 'http://app.localhost';
process.env.STAFF_BASE_URL = 'http://staff.localhost';
process.env.SESSION_SECRET ??= 'test-only-session-value';
process.env.NODE_ENV = 'development'; // plain-HTTP cookies for supertest

const { createApp } = await import('../../../app.js');
const { query, closePool, withTransaction } = await import('../../../shared/db.js');
const { endOldCredentials } = await import('../../identity/index.js');

const APP = 'app.localhost';
const CHOSEN = 'a-long-unusual-passphrase';
const WRONG = 'not-the-right-passphrase';
const ME = { id: '00000000-0000-4000-8000-000000000491', role: 'CUSTOMER' };
const OTHER = { id: '00000000-0000-4000-8000-000000000492', role: 'CUSTOMER' };
const MY_EMAIL = 't49-me@test.invalid';
const OTHER_EMAIL = 't49-other@test.invalid';
const NEW_EMAIL = 't49-new@test.invalid';
const SIGNED_OUT = '/login?next=%2Fprofile';

let app;
let chosenHash;
let earlierEvents = [];
const sent = [];

async function resetCustomer({ id }, email) {
  await query(
    `INSERT INTO app_user (id, email, password_hash, role, status, email_verified_at)
     VALUES ($1, $2, $3, 'CUSTOMER', 'ACTIVE', now())
     ON CONFLICT (id) DO UPDATE SET email = EXCLUDED.email, password_hash = EXCLUDED.password_hash,
       role = 'CUSTOMER', status = 'ACTIVE', failed_login_count = 0, locked_until = NULL`,
    [id, email, chosenHash],
  );
  await query(
    `INSERT INTO customer_profile (user_id, full_name, phone_number)
     VALUES ($1, 'T49 Customer', '+447700900491') ON CONFLICT DO NOTHING`,
    [id],
  );
  await query('DELETE FROM email_token WHERE user_id = $1', [id]);
}

async function emailOf({ id }) {
  const { rows } = await query('SELECT email, failed_login_count FROM app_user WHERE id = $1', [
    id,
  ]);
  return rows[0];
}

async function changeTokens() {
  const { rows } = await query(
    `SELECT token_hash, pending_email, used_at,
            extract(epoch FROM expires_at - created_at)::int AS lifetime_seconds
     FROM email_token WHERE user_id = $1 AND purpose = 'EMAIL_CHANGE' ORDER BY created_at`,
    [ME.id],
  );
  return rows;
}

async function eventsFor(eventType) {
  const { rows } = await query(
    `SELECT portal FROM security_event
     WHERE event_type = $1 AND user_id = $2 AND NOT (id = ANY($3::uuid[]))`,
    [eventType, ME.id, earlierEvents],
  );
  return rows;
}

function csrfFrom(html) {
  return html.match(/name="_csrf" value="([^"]+)"/)?.[1];
}

function tokenFrom(email) {
  return email.text.match(/confirm-email\?token=([A-Za-z0-9_-]{43})/)?.[1];
}

const signedIn = () => signInAs(request.agent(app), ME);

/** W-19: open the form, then ask for the change, as a person would. */
async function requestChange(agent, fields) {
  const page = await agent.get('/profile/email').set('Host', APP).expect(200);
  return agent
    .post('/profile/email')
    .set('Host', APP)
    .type('form')
    .send({ _csrf: csrfFrom(page.text), ...fields });
}

/** The raw token from the email sent for one change request. */
async function emailedToken(newEmail = NEW_EMAIL) {
  sent.length = 0;
  const res = await requestChange(await signedIn(), { newEmail, currentPassword: CHOSEN });
  assert.equal(res.headers.location, '/profile/email/sent');
  assert.equal(sent.length, 1);
  return tokenFrom(sent[0]);
}

/** Open the emailed link and press the button, signed out, as on a phone. */
async function confirm(token) {
  const agent = request.agent(app);
  const page = await agent.get(`/confirm-email?token=${token}`).set('Host', APP).expect(200);
  return agent
    .post('/confirm-email')
    .set('Host', APP)
    .type('form')
    .send({ _csrf: csrfFrom(page.text), token });
}

async function signInWith(email) {
  const agent = request.agent(app);
  const page = await agent.get('/login').set('Host', APP);
  return agent
    .post('/login')
    .set('Host', APP)
    .type('form')
    .send({ _csrf: csrfFrom(page.text), email, password: CHOSEN });
}

describe('US-ACC-02 change my email address', () => {
  before(async () => {
    const { rows } = await query('SELECT current_database() AS name');
    assert.equal(rows[0].name, 'garage_test', 'Accounts tests need the garage_test database');
    chosenHash = await hash(CHOSEN, { type: argon2id });
  });

  beforeEach(async () => {
    app = createApp({ sendMail: async (email) => void sent.push(email) });
    sent.length = 0;
    // Free the test addresses first, in case a run stopped half-way
    await query(
      `UPDATE app_user SET email = id::text || '@t49.invalid' WHERE id = ANY($1::uuid[])`,
      [[ME.id, OTHER.id]],
    );
    await resetCustomer(ME, MY_EMAIL);
    await resetCustomer(OTHER, OTHER_EMAIL);
    const { rows } = await query('SELECT id FROM security_event WHERE user_id = $1', [ME.id]);
    earlierEvents = rows.map((r) => r.id);
  });

  after(() => closePool());

  test('US-ACC-02 AC1: the new address gets a 24-hour link; until it is opened I keep my old email', async () => {
    const res = await requestChange(await signedIn(), {
      newEmail: ' T49-New@Test.Invalid ',
      currentPassword: CHOSEN,
    });
    assert.equal(res.headers.location, '/profile/email/sent');

    assert.equal(sent.length, 1);
    assert.equal(sent[0].to, NEW_EMAIL); // trimmed and lower-cased (EC-45)
    assert.match(sent[0].text, /http:\/\/app\.localhost\/confirm-email\?token=[A-Za-z0-9_-]{43}/);
    const [token] = await changeTokens();
    assert.equal(token.pending_email, NEW_EMAIL);
    assert.equal(token.lifetime_seconds, 24 * 60 * 60); // EC-45: as AD-13's verification link
    assert.equal(token.token_hash, createHash('sha256').update(tokenFrom(sent[0])).digest('hex'));

    assert.equal((await emailOf(ME)).email, MY_EMAIL);
    assert.equal((await signInWith(MY_EMAIL)).headers.location, '/dashboard');
    const page = await (await signedIn()).get('/profile/email/sent').set('Host', APP);
    assert.match(page.text, /Check your new inbox to confirm/);
  });

  test('US-ACC-02 AC1: opening the link, signed out, switches my sign-in email once', async () => {
    const token = await emailedToken();
    // A mail scanner opening the link changes nothing
    await request(app).get(`/confirm-email?token=${token}`).set('Host', APP).expect(200);
    assert.equal((await emailOf(ME)).email, MY_EMAIL);

    const res = await confirm(token);
    assert.equal(res.headers.location, '/confirm-email/done');
    const done = await request(app).get('/confirm-email/done').set('Host', APP);
    assert.match(done.text, /Your email has been changed. Sign in with your new address./);

    assert.equal((await emailOf(ME)).email, NEW_EMAIL);
    assert.equal((await signInWith(NEW_EMAIL)).headers.location, '/dashboard');
    assert.equal((await signInWith(MY_EMAIL)).status, 401);
    assert.equal((await confirm(token)).status, 400); // single use
  });

  test('US-ACC-02 AC2 [Sec]: an email that is already taken gets the same page, and nothing is sent', async () => {
    const res = await requestChange(await signedIn(), {
      newEmail: OTHER_EMAIL,
      currentPassword: CHOSEN,
    });
    assert.equal(res.headers.location, '/profile/email/sent');
    assert.equal(sent.length, 0);
    assert.deepEqual(await changeTokens(), []);
    assert.equal((await emailOf(ME)).email, MY_EMAIL);
  });

  test('US-ACC-02 AC2 (EC-45): an address taken after the link was sent is refused, and nothing changes', async () => {
    const token = await emailedToken();
    await query('UPDATE app_user SET email = $2 WHERE id = $1', [OTHER.id, NEW_EMAIL]);
    sent.length = 0; // forget the link email, so only a notice would be counted below

    const res = await confirm(token);
    assert.equal(res.status, 400);
    assert.match(res.text, /This link no longer works/);
    assert.equal((await emailOf(ME)).email, MY_EMAIL);
    assert.equal((await emailOf(OTHER)).email, NEW_EMAIL);
    assert.deepEqual(await eventsFor('EMAIL_CHANGED'), []);
    assert.equal(sent.length, 0); // no notice
  });

  test('US-ACC-02 AC3 [Sec]: a wrong current password changes nothing and is logged, without counting toward lockout', async () => {
    const res = await requestChange(await signedIn(), {
      newEmail: NEW_EMAIL,
      currentPassword: WRONG,
    });
    assert.equal(res.status, 401);
    assert.match(res.text, /Your current password is incorrect/);
    assert.equal(res.text.includes(WRONG), false); // never re-filled
    assert.deepEqual(await changeTokens(), []);
    assert.equal(sent.length, 0);
    assert.deepEqual(await eventsFor('REAUTH_FAILED'), [{ portal: 'APP' }]);
    assert.equal((await emailOf(ME)).failed_login_count, 0); // EC-40
  });

  test('US-ACC-02 AC3 (EC-45): the password is checked first, before the same-email and taken checks', async () => {
    for (const newEmail of [MY_EMAIL, OTHER_EMAIL]) {
      const res = await requestChange(await signedIn(), {
        newEmail,
        currentPassword: WRONG,
      });
      assert.equal(res.status, 401, newEmail);
      assert.match(res.text, /Your current password is incorrect/);
      assert.doesNotMatch(res.text, /That is already your email/);
    }
  });

  test('US-ACC-02 AC4 [Sec]: the old address is told, without the new one; it is logged and every session ends', async () => {
    const laptop = await signedIn();
    await laptop.get('/profile').set('Host', APP).expect(200);

    await confirm(await emailedToken());

    assert.equal(sent.length, 2); // the link, then the notice
    const notice = sent[1];
    assert.equal(notice.to, MY_EMAIL);
    assert.equal(notice.text.includes(NEW_EMAIL), false);
    assert.match(notice.text, /contact the garage/);
    assert.deepEqual(await eventsFor('EMAIL_CHANGED'), [{ portal: 'APP' }]);
    await laptop.get('/profile').set('Host', APP).expect(302).expect('Location', SIGNED_OUT);
  });

  test('EC-45: the same email as now is a field error', async () => {
    const res = await requestChange(await signedIn(), {
      newEmail: 'T49-ME@test.invalid',
      currentPassword: CHOSEN,
    });
    assert.equal(res.status, 400);
    assert.match(res.text, /That is already your email./);
    assert.equal(sent.length, 0);
  });

  test('EC-45: a new request cancels the older link', async () => {
    const first = await emailedToken();
    const second = await emailedToken('t49-newer@test.invalid');
    assert.equal((await confirm(first)).status, 400);
    assert.equal((await confirm(second)).status, 302);
    assert.equal((await emailOf(ME)).email, 't49-newer@test.invalid');
  });

  test('EC-45, NFR-SEC-12: a password change or reset cancels a pending email change', async () => {
    const token = await emailedToken();
    await withTransaction((db) => endOldCredentials(ME.id, { db })); // what both of them run
    assert.equal((await confirm(token)).status, 400);
    assert.equal((await emailOf(ME)).email, MY_EMAIL);
  });

  test('US-ACC-02 [Sec]: an expired, made-up or malformed link is refused', async () => {
    const token = await emailedToken();
    await query(
      `UPDATE email_token SET created_at = now() - interval '25 hours',
         expires_at = now() - interval '1 hour' WHERE user_id = $1`,
      [ME.id],
    );
    for (const link of [token, 'A'.repeat(43)]) {
      const res = await confirm(link);
      assert.equal(res.status, 400);
      assert.match(res.text, /This link no longer works/);
    }
    await request(app).get('/confirm-email?token=not-a-token').set('Host', APP).expect(400);
    assert.equal((await emailOf(ME)).email, MY_EMAIL);
  });

  test('W-19: an invalid email address is refused with the reason', async () => {
    const res = await requestChange(await signedIn(), {
      newEmail: 'not-an-email',
      currentPassword: CHOSEN,
    });
    assert.equal(res.status, 400);
    assert.match(res.text, /Enter a valid email address/);
    assert.equal(sent.length, 0);
  });

  test('W-18: the profile has a Change button next to the email', async () => {
    const page = await (await signedIn()).get('/profile').set('Host', APP).expect(200);
    assert.match(page.text, new RegExp(`${MY_EMAIL} <a href="/profile/email">Change</a>`));
  });

  test('NFR-SEC-08 [Sec]: asking for or confirming a change without the CSRF token is refused', async () => {
    const me = await signedIn();
    await me
      .post('/profile/email')
      .set('Host', APP)
      .type('form')
      .send({ newEmail: NEW_EMAIL, currentPassword: CHOSEN })
      .expect(403);
    const token = await emailedToken();
    await request(app)
      .post('/confirm-email')
      .set('Host', APP)
      .type('form')
      .send({ token })
      .expect(403);
    assert.equal((await emailOf(ME)).email, MY_EMAIL);
  });

  test('NFR-SEC-01 [Sec]: changing needs a signed-in customer; both pages are customer portal only', async () => {
    const out = await request(app).get('/profile/email').set('Host', APP).expect(302);
    assert.equal(out.headers.location, '/login?next=%2Fprofile%2Femail');
    await request(app).get('/profile/email').set('Host', 'staff.localhost').expect(404);
    await request(app).get('/confirm-email').set('Host', 'staff.localhost').expect(404);
  });
});
