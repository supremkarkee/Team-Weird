// T-37.2: NFR-SEC-05 and AD-10 rate limits on the sign-in, registration and resend routes,
// through the real app and the garage_test database. Done when: bursts get 429.
// Each test gets a new app, so every count starts at zero. Most tests use emails with no
// account: the limits count what is typed, so they never reveal whether an account exists.
import assert from 'node:assert/strict';
import { setTimeout as sleep } from 'node:timers/promises';
import { after, before, beforeEach, describe, test } from 'node:test';
import { hash, argon2id } from 'argon2';
import request from 'supertest';

process.env.APP_BASE_URL = 'http://app.localhost';
process.env.STAFF_BASE_URL = 'http://staff.localhost';
process.env.SESSION_SECRET ??= 'test-only-session-value';
process.env.NODE_ENV = 'development'; // plain-HTTP cookies for supertest

const { createApp } = await import('../../../app.js');
const { query, closePool } = await import('../../../shared/db.js');
const { hashAttemptedIdentifier } = await import('../../../shared/securityLog.js');

const APP = 'app.localhost';
const STAFF = 'staff.localhost';
const CHOSEN = 'a-long-unusual-passphrase';
const WRONG = 'not-the-right-passphrase';
const NOBODY = 't37-nobody@test.invalid';
const STAFF_ACCOUNTS = [
  { id: '00000000-0000-4000-8000-000000000371', email: 't37-admin@test.invalid' },
  { id: '00000000-0000-4000-8000-000000000372', email: 't37-tech@test.invalid' },
];

let app;
let passwordHash;
const sent = [];

function csrfFrom(html) {
  return html.match(/name="_csrf" value="([^"]+)"/)?.[1];
}

/** Open a page for its CSRF token, then post a form to path, as a person would. */
async function post(agent, host, formPage, path, fields) {
  const page = await agent.get(formPage).set('Host', host);
  return agent
    .post(path)
    .set('Host', host)
    .type('form')
    .send({ _csrf: csrfFrom(page.text), ...fields });
}

const customerSignIn = (email, password = WRONG) =>
  post(request.agent(app), APP, '/login', '/login', { email, password });
const staffSignIn = (email, password = WRONG) =>
  post(request.agent(app), STAFF, '/login', '/login', { email, password });
const resendVerification = (email) =>
  post(request.agent(app), APP, '/signup', '/verify-email/resend', { email });

/** A staff agent that has passed the password step and is waiting for its code. */
async function waitingForCode(account) {
  const agent = request.agent(app);
  const res = await post(agent, STAFF, '/login', '/login', {
    email: account.email,
    password: CHOSEN,
  });
  assert.equal(res.headers.location, '/login/code');
  return agent;
}

const resendCode = (agent) => post(agent, STAFF, '/login/code', '/login/code/resend', {});

/** RATE_LIMITED events for a typed email. Written without waiting, so poll briefly. */
async function rateLimitedCount(email) {
  const { rows } = await query(
    `SELECT count(*)::int AS n FROM security_event
     WHERE event_type = 'RATE_LIMITED' AND attempted_identifier_hash = $1`,
    [hashAttemptedIdentifier(email)],
  );
  return rows[0].n;
}

async function eventuallyMore(email, before) {
  for (let attempt = 0; attempt < 50; attempt += 1) {
    if ((await rateLimitedCount(email)) > before) return true;
    await sleep(20);
  }
  return false;
}

describe('T-37.2 NFR-SEC-05 rate limits on sign-in, registration and resends', () => {
  before(async () => {
    const { rows } = await query('SELECT current_database() AS name');
    assert.equal(rows[0].name, 'garage_test', 'Identity tests need the garage_test database');
    passwordHash = await hash(CHOSEN, { type: argon2id });
  });

  beforeEach(async () => {
    app = createApp({ sendMail: async (email) => void sent.push(email) });
    sent.length = 0;
    for (const { id, email } of STAFF_ACCOUNTS) {
      await query(
        `INSERT INTO app_user (id, email, password_hash, role, status, email_verified_at)
         VALUES ($1, $2, $3, 'GARAGE_ADMIN', 'ACTIVE', now())
         ON CONFLICT (id) DO UPDATE
         SET email = EXCLUDED.email, password_hash = EXCLUDED.password_hash,
             role = 'GARAGE_ADMIN', status = 'ACTIVE', failed_login_count = 0,
             locked_until = NULL`,
        [id, email, passwordHash],
      );
      await query(
        `INSERT INTO staff_profile (user_id, full_name) VALUES ($1, 'T37 Staff')
         ON CONFLICT DO NOTHING`,
        [id],
      );
    }
  });

  after(() => closePool());

  test('NFR-SEC-05, AD-10: customer sign-in allows 5 tries per account per minute, then 429', async () => {
    const typed = '  T37-Nobody@Test.Invalid ';
    const earlier = await rateLimitedCount(typed);
    for (let i = 1; i <= 5; i += 1) assert.equal((await customerSignIn(NOBODY)).status, 401);
    // Any letter case or spacing is the same account
    assert.equal((await customerSignIn(typed)).status, 429);
    assert.equal(await eventuallyMore(typed, earlier), true); // logged as RATE_LIMITED
  });

  test('NFR-SEC-05, AD-10: customer sign-in allows 20 tries per IP per minute, then 429', async () => {
    for (let i = 1; i <= 20; i += 1) {
      assert.equal((await customerSignIn(`t37-ip-${i}@test.invalid`)).status, 401);
    }
    assert.equal((await customerSignIn('t37-ip-21@test.invalid')).status, 429);
  });

  test('NFR-SEC-05, AD-10: staff sign-in allows 5 tries per account per minute, then 429', async () => {
    const earlier = await rateLimitedCount(NOBODY);
    for (let i = 1; i <= 5; i += 1) assert.equal((await staffSignIn(NOBODY)).status, 401);
    assert.equal((await staffSignIn(NOBODY)).status, 429);
    assert.equal(await eventuallyMore(NOBODY, earlier), true); // logged as RATE_LIMITED
  });

  test('NFR-SEC-05, AD-10: staff sign-in allows 20 tries per IP per minute, then 429', async () => {
    for (let i = 1; i <= 20; i += 1) {
      assert.equal((await staffSignIn(`t37-ip-${i}@test.invalid`)).status, 401);
    }
    assert.equal((await staffSignIn('t37-ip-21@test.invalid')).status, 429);
  });

  test('NFR-SEC-05: staff and customer sign-in keep separate counts', async () => {
    for (let i = 1; i <= 5; i += 1) await staffSignIn(NOBODY);
    assert.equal((await staffSignIn(NOBODY)).status, 429);
    assert.equal((await customerSignIn(NOBODY)).status, 401); // the customer portal's count is 0
  });

  test('NFR-SEC-05, AD-10: registration allows 5 per hour per IP, then 429', async () => {
    // The limit is checked before the form, so incomplete forms count too and create nothing
    for (let i = 1; i <= 5; i += 1) {
      const res = await post(request.agent(app), APP, '/signup', '/signup', {});
      assert.equal(res.status, 400);
    }
    const sixth = await post(request.agent(app), APP, '/signup', '/signup', {});
    assert.equal(sixth.status, 429);
  });

  test('EC-37: verification resend allows 3 per hour per email, whether or not it has an account', async () => {
    for (let i = 1; i <= 3; i += 1) {
      assert.equal((await resendVerification(NOBODY)).headers.location, '/signup/check-email');
    }
    assert.equal((await resendVerification(' T37-NOBODY@test.invalid')).status, 429);
    assert.equal((await resendVerification('t37-someone-else@test.invalid')).status, 302);
  });

  test('EC-37: verification resend allows 5 per hour per IP, then 429', async () => {
    for (let i = 1; i <= 5; i += 1) {
      assert.equal((await resendVerification(`t37-resend-${i}@test.invalid`)).status, 302);
    }
    assert.equal((await resendVerification('t37-resend-6@test.invalid')).status, 429);
  });

  test('EC-37: a staff code resend is allowed 3 times per 10 minutes per account, then 429', async () => {
    const agent = await waitingForCode(STAFF_ACCOUNTS[0]);
    for (let i = 1; i <= 3; i += 1) assert.equal((await resendCode(agent)).status, 200);
    assert.equal((await resendCode(agent)).status, 429);
    assert.equal(sent.length, 4); // the first code and three resends, nothing after the 429

    // Another account waiting for its code, from the same IP, has its own count
    const other = await waitingForCode(STAFF_ACCOUNTS[1]);
    assert.equal((await resendCode(other)).status, 200);
  });

  test('AD-02: entering the code has no rate limit; wrong codes lead to the lockout instead', async () => {
    const agent = await waitingForCode(STAFF_ACCOUNTS[0]);
    for (let i = 1; i <= 4; i += 1) {
      const res = await post(agent, STAFF, '/login/code', '/login/code', { code: '000000' });
      assert.equal(res.status, 401); // never 429
    }
  });
});
