// US-AUTH-02 and US-AUTH-05 (Application user stories), AD-02, against ERD §1 and §7,
// through the real app and the garage_test database. The test accounts have fixed IDs
// and are reset before each test, not deleted, because the security log keeps rows
// that point at them (ERD §7: append-only).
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
const { hashSessionId } = await import('../../../shared/session-store.js');
const { hashAttemptedIdentifier } = await import('../../../shared/securityLog.js');

const APP = 'app.localhost';
const PASSWORD = 'a-long-unusual-passphrase';
const ACCOUNTS = {
  customer: { id: '00000000-0000-4000-8000-000000000291', email: 't29-customer@test.invalid' },
  unverified: { id: '00000000-0000-4000-8000-000000000292', email: 't29-unverified@test.invalid' },
  staff: { id: '00000000-0000-4000-8000-000000000293', email: 't29-staff@test.invalid' },
  disabled: { id: '00000000-0000-4000-8000-000000000294', email: 't29-disabled@test.invalid' },
};
const UNKNOWN = 't29-nobody@test.invalid';
// Not signed in: a customer-only page sends you to sign in (US-PUB-02, T-31.1)
const SIGNED_OUT = '/login?next=%2Fvehicles';

let passwordHash;
let earlierEvents = [];

/** Create or reset one test account to a known state. */
async function resetAccount(
  { id, email },
  { role = 'CUSTOMER', status = 'ACTIVE', verified = true },
) {
  await query(
    `INSERT INTO app_user (id, email, password_hash, role, status, email_verified_at)
     VALUES ($1, $2, $3, $4, $5, CASE WHEN $6 THEN now() END)
     ON CONFLICT (id) DO UPDATE
     SET email = EXCLUDED.email, password_hash = EXCLUDED.password_hash, role = EXCLUDED.role,
         status = EXCLUDED.status, email_verified_at = EXCLUDED.email_verified_at,
         failed_login_count = 0, locked_until = NULL, last_login_at = NULL`,
    [id, email, passwordHash, role, status, verified],
  );
  if (role === 'CUSTOMER') {
    await query(
      `INSERT INTO customer_profile (user_id, full_name, phone_number)
       VALUES ($1, 'Test Customer', '+447700900123') ON CONFLICT DO NOTHING`,
      [id],
    );
  } else {
    await query(
      `INSERT INTO staff_profile (user_id, full_name) VALUES ($1, 'Test Staff')
       ON CONFLICT DO NOTHING`,
      [id],
    );
  }
}

async function userRow(id) {
  const { rows } = await query(
    `SELECT failed_login_count, locked_until, last_login_at,
            extract(epoch FROM locked_until - now())::float AS locked_for_seconds
     FROM app_user WHERE id = $1`,
    [id],
  );
  return rows[0];
}

/**
 * Security events of one type for one account, written during the current test. Picked
 * out by ID rather than by time: the Docker Desktop clock can step back between tests.
 */
async function eventsFor(eventType, userId) {
  const { rows } = await query(
    `SELECT portal FROM security_event
     WHERE event_type = $1 AND user_id = $2 AND NOT (id = ANY($3::uuid[]))`,
    [eventType, userId, earlierEvents],
  );
  return rows;
}

function csrfFrom(html) {
  return html.match(/name="_csrf" value="([^"]+)"/)?.[1];
}

function sidCookie(res) {
  return res.headers['set-cookie']?.find((c) => c.startsWith('sid='))?.split(';')[0];
}

/** The raw session ID inside a signed `sid=s%3A<id>.<signature>` cookie. */
function sessionIdFrom(cookie) {
  const value = decodeURIComponent(cookie.slice('sid='.length));
  return value.slice(2, value.lastIndexOf('.'));
}

async function signIn(agent, email, password = PASSWORD) {
  const page = await agent.get('/login').set('Host', APP).expect(200);
  return agent
    .post('/login')
    .set('Host', APP)
    .type('form')
    .send({ _csrf: csrfFrom(page.text), email, password });
}

describe('US-AUTH-02 and US-AUTH-05 customer sign-in and sign-out', () => {
  let app;

  before(async () => {
    const { rows } = await query('SELECT current_database() AS name');
    assert.equal(rows[0].name, 'garage_test', 'Identity tests need the garage_test database');
    passwordHash = await hash(PASSWORD, { type: argon2id });
  });

  beforeEach(async () => {
    // A new app for each test, so the NFR-SEC-05 rate limits start at zero (T-37.2)
    app = createApp();
    const { rows } = await query(
      `SELECT id FROM security_event
       WHERE user_id = ANY($1::uuid[]) OR attempted_identifier_hash = $2`,
      [Object.values(ACCOUNTS).map((a) => a.id), hashAttemptedIdentifier(UNKNOWN)],
    );
    earlierEvents = rows.map((r) => r.id);
    await resetAccount(ACCOUNTS.customer, {});
    await resetAccount(ACCOUNTS.unverified, { verified: false });
    await resetAccount(ACCOUNTS.staff, { role: 'TECHNICIAN' });
    await resetAccount(ACCOUNTS.disabled, { status: 'DISABLED' });
  });

  after(() => closePool());

  test('US-AUTH-02 AC1: correct details and a verified email start a session', async () => {
    const agent = request.agent(app);
    const res = await signIn(agent, ACCOUNTS.customer.email);
    assert.equal(res.status, 302);
    assert.equal(res.headers.location, '/dashboard');

    await agent.get('/vehicles').set('Host', APP).expect(200); // a customer-only page
    assert.notEqual((await userRow(ACCOUNTS.customer.id)).last_login_at, null);
    assert.equal((await eventsFor('LOGIN_SUCCESS', ACCOUNTS.customer.id)).length, 1);
  });

  test('US-AUTH-02 AC1: the email is matched in any letter case', async () => {
    const res = await signIn(request.agent(app), '  T29-Customer@Test.Invalid ');
    assert.equal(res.headers.location, '/dashboard');
  });

  test('US-AUTH-02 AC2: an unverified email is asked to verify, with a way to resend the link', async () => {
    const agent = request.agent(app);
    const res = await signIn(agent, ACCOUNTS.unverified.email);
    assert.equal(res.status, 403);
    assert.match(res.text, /Verify your email first/);
    assert.match(res.text, /action="\/verify-email\/resend"/);
    await agent.get('/vehicles').set('Host', APP).expect('Location', SIGNED_OUT); // not signed in
  });

  test('US-AUTH-02 AC3 [Sec]: a wrong password and an unknown email get the same generic message', async () => {
    const wrong = await signIn(request.agent(app), ACCOUNTS.customer.email, 'not-the-password!');
    const unknown = await signIn(request.agent(app), UNKNOWN);
    for (const res of [wrong, unknown]) {
      assert.equal(res.status, 401);
      assert.match(res.text, /Your email or password is incorrect/);
      assert.doesNotMatch(res.text, /locked|verify your email|no account/i);
      assert.equal(res.text.includes('not-the-password!'), false); // never re-filled
    }
  });

  test('US-AUTH-02 AC3 [Sec]: failures are logged; an unknown email is stored only as a hash', async () => {
    await signIn(request.agent(app), ACCOUNTS.customer.email, 'not-the-password!');
    await signIn(request.agent(app), UNKNOWN);

    assert.equal((await eventsFor('LOGIN_FAILED', ACCOUNTS.customer.id)).length, 1);
    const { rows } = await query(
      `SELECT user_id, attempted_identifier_hash, portal FROM security_event
        WHERE event_type = 'LOGIN_FAILED' AND NOT (id = ANY($1::uuid[]))
        AND attempted_identifier_hash = $2`,
      [earlierEvents, hashAttemptedIdentifier(UNKNOWN)],
    );
    assert.equal(rows.length, 1);
    assert.equal(rows[0].user_id, null);
    assert.equal(rows[0].portal, 'APP');
    assert.notEqual(rows[0].attempted_identifier_hash, UNKNOWN); // the email itself is never stored
  });

  test('US-AUTH-02 AC4 [Sec]: 5 failures in a row lock the account for 15 minutes, even for the right password', async () => {
    for (let i = 1; i <= 5; i += 1) {
      const res = await signIn(request.agent(app), ACCOUNTS.customer.email, `wrong-password-${i}`);
      assert.equal(res.status, 401);
      assert.match(res.text, /Your email or password is incorrect/);
    }
    const row = await userRow(ACCOUNTS.customer.id);
    assert.ok(row.locked_for_seconds > 14 * 60 && row.locked_for_seconds <= 15 * 60); // AD-02
    assert.equal((await eventsFor('LOCKOUT', ACCOUNTS.customer.id)).length, 1);

    // A new app, so the per-account rate limit (5 per minute) starts at zero while the lock
    // stays in the database: the 6th try reaches the lockout check, not a 429 (T-37.2)
    app = createApp();
    const sixth = await signIn(request.agent(app), ACCOUNTS.customer.email); // right password
    assert.equal(sixth.status, 401);
    assert.match(sixth.text, /locked for 15 minutes/);
  });

  test('US-AUTH-02 AC4: once the 15 minutes have passed, the right password works again', async () => {
    await query(`UPDATE app_user SET locked_until = now() - interval '1 second' WHERE id = $1`, [
      ACCOUNTS.customer.id,
    ]);
    const res = await signIn(request.agent(app), ACCOUNTS.customer.email);
    assert.equal(res.headers.location, '/dashboard');
  });

  test('US-AUTH-02 AC4: a successful sign-in resets the count of failures in a row', async () => {
    for (let i = 1; i <= 4; i += 1) {
      await signIn(request.agent(app), ACCOUNTS.customer.email, `wrong-password-${i}`);
    }
    await signIn(request.agent(app), ACCOUNTS.customer.email);
    assert.equal((await userRow(ACCOUNTS.customer.id)).failed_login_count, 0);
  });

  test('US-AUTH-02 AC5 [Sec]: a staff account cannot sign in at the customer portal', async () => {
    const agent = request.agent(app);
    const res = await signIn(agent, ACCOUNTS.staff.email);
    assert.equal(res.status, 401);
    assert.match(res.text, /Your email or password is incorrect/);
    await agent.get('/vehicles').set('Host', APP).expect('Location', SIGNED_OUT);
  });

  test('US-AUTH-02 [Sec]: a disabled account gets the same generic message', async () => {
    const res = await signIn(request.agent(app), ACCOUNTS.disabled.email);
    assert.equal(res.status, 401);
    assert.match(res.text, /Your email or password is incorrect/);
  });

  test('NFR-SEC-04 [Sec]: the session ID changes at sign-in, so a planted one is useless', async () => {
    const agent = request.agent(app);
    const page = await agent.get('/login').set('Host', APP);
    const before = sidCookie(page);
    const res = await agent
      .post('/login')
      .set('Host', APP)
      .type('form')
      .send({ _csrf: csrfFrom(page.text), email: ACCOUNTS.customer.email, password: PASSWORD });
    const after = sidCookie(res);
    assert.ok(before && after);
    assert.notEqual(after, before);

    // The pre-sign-in cookie does not carry the signed-in session
    await request(app)
      .get('/vehicles')
      .set('Host', APP)
      .set('Cookie', before)
      .expect('Location', SIGNED_OUT);
  });

  test('US-AUTH-05 AC1 [Sec]: signing out revokes the session on the server; the old cookie no longer works', async () => {
    const agent = request.agent(app);
    const signedIn = await signIn(agent, ACCOUNTS.customer.email);
    const cookie = sidCookie(signedIn);
    await request(app).get('/vehicles').set('Host', APP).set('Cookie', cookie).expect(200);

    const page = await agent.get('/vehicles').set('Host', APP);
    const out = await agent
      .post('/logout')
      .set('Host', APP)
      .type('form')
      .send({ _csrf: csrfFrom(page.text) });
    assert.equal(out.status, 302);
    assert.match(out.headers['set-cookie'].join(';'), /sid=;/); // cookie cleared

    // Reusing the old cookie, as someone who copied it would
    await request(app)
      .get('/vehicles')
      .set('Host', APP)
      .set('Cookie', cookie)
      .expect('Location', SIGNED_OUT);

    const { rows } = await query('SELECT revoked_at FROM session WHERE token_hash = $1', [
      hashSessionId(sessionIdFrom(cookie), process.env.SESSION_SECRET),
    ]);
    assert.notEqual(rows[0]?.revoked_at ?? null, null);
  });

  test('US-AUTH-05 [Sec]: the sign-out button is on customer pages and posts with the CSRF token', async () => {
    const agent = request.agent(app);
    await signIn(agent, ACCOUNTS.customer.email);
    const page = await agent.get('/vehicles').set('Host', APP).expect(200);
    assert.match(page.text, /<form method="post" action="\/logout">/);
    await agent.post('/logout').set('Host', APP).type('form').send({}).expect(403); // no token
  });

  test('NFR-SEC-08 [Sec]: signing in without the CSRF token is refused', async () => {
    await request(app)
      .post('/login')
      .set('Host', APP)
      .type('form')
      .send({ email: ACCOUNTS.customer.email, password: PASSWORD })
      .expect(403);
  });

  test('NFR-SEC-01 [Sec]: customer sign-in is only on the customer portal', async () => {
    // The staff portal's /login is the staff sign-in page (W-22, T-33.2), not this one
    const staff = await request(app).get('/login').set('Host', 'staff.localhost').expect(200);
    assert.match(staff.text, /<h1>Staff sign in<\/h1>/);
    assert.doesNotMatch(staff.text, /Create an account/);
  });
});
