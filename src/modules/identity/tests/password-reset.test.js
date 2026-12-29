// US-AUTH-08 (Application user stories), AD-13, NFR-SEC-05, NFR-SEC-12, MS-APP-02 and
// MS-APP-15, against ERD §1 and §7, through the real app and the garage_test database.
// Emails are captured by an injected sendMail. The test accounts have fixed IDs and are
// reset before each test, not deleted, because the security log keeps rows that point
// at them (ERD §7: append-only). Each test gets a new app, so rate limits start at zero.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { after, before, beforeEach, describe, test } from 'node:test';
import { hash, argon2id } from 'argon2';
import request from 'supertest';

process.env.APP_BASE_URL = 'http://app.localhost';
process.env.STAFF_BASE_URL = 'http://staff.localhost';
process.env.SESSION_SECRET ??= 'test-only-session-value';
process.env.NODE_ENV = 'development'; // plain-HTTP cookies for supertest

const { createApp } = await import('../../../app.js');
const { query, closePool } = await import('../../../shared/db.js');
const { MailError } = await import('../../../shared/mail.js');

const APP = 'app.localhost';
const OLD_PASSWORD = 'the-old-long-passphrase';
const NEW_PASSWORD = 'a-brand-new-long-passphrase';
const ACCOUNTS = {
  customer: { id: '00000000-0000-4000-8000-000000000351', email: 't35-customer@test.invalid' },
  unverified: { id: '00000000-0000-4000-8000-000000000352', email: 't35-unverified@test.invalid' },
  staff: { id: '00000000-0000-4000-8000-000000000353', email: 't35-staff@test.invalid' },
  disabled: { id: '00000000-0000-4000-8000-000000000354', email: 't35-disabled@test.invalid' },
};
const UNKNOWN = 't35-nobody@test.invalid';
const SIGNED_OUT = '/login?next=%2Fvehicles';
const SENT = '/forgot-password/sent';

let oldPasswordHash;
let earlierEvents = [];
let app;
const sent = [];
let mailFails = false;
async function fakeSendMail(email) {
  if (mailFails) throw new MailError();
  sent.push(email);
}

/** Create or reset one test account to a known state, with the old password. */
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
         failed_login_count = 0, locked_until = NULL`,
    [id, email, oldPasswordHash, role, status, verified],
  );
  const profile =
    role === 'CUSTOMER'
      ? `INSERT INTO customer_profile (user_id, full_name, phone_number)
         VALUES ($1, 'Test Customer', '+447700900123') ON CONFLICT DO NOTHING`
      : `INSERT INTO staff_profile (user_id, full_name) VALUES ($1, 'Test Staff')
         ON CONFLICT DO NOTHING`;
  await query(profile, [id]);
  await query(`DELETE FROM email_token WHERE user_id = $1`, [id]);
}

async function resetTokens(account = ACCOUNTS.customer) {
  const { rows } = await query(
    `SELECT token_hash, used_at,
            extract(epoch FROM expires_at - created_at)::int AS lifetime_seconds
     FROM email_token WHERE user_id = $1 AND purpose = 'PASSWORD_RESET' ORDER BY created_at`,
    [account.id],
  );
  return rows;
}

async function userRow(account) {
  const { rows } = await query(
    `SELECT failed_login_count, locked_until, email_verified_at FROM app_user WHERE id = $1`,
    [account.id],
  );
  return rows[0];
}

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

function tokenFrom(email) {
  return email.text.match(/reset-password\?token=([A-Za-z0-9_-]{43})/)?.[1];
}

/** W-05: fill in the forgot-password form, as a person would. */
async function requestReset(email) {
  const agent = request.agent(app);
  const page = await agent.get('/forgot-password').set('Host', APP).expect(200);
  return agent
    .post('/forgot-password')
    .set('Host', APP)
    .type('form')
    .send({ _csrf: csrfFrom(page.text), email });
}

/** The raw token from the email sent for one reset request. */
async function emailedToken(account = ACCOUNTS.customer) {
  sent.length = 0;
  assert.equal((await requestReset(account.email)).status, 302);
  assert.equal(sent.length, 1);
  return tokenFrom(sent[0]);
}

/** W-06: open the emailed link, then set a new password. */
async function setPassword(token, password = NEW_PASSWORD) {
  const agent = request.agent(app);
  const page = await agent.get(`/reset-password?token=${token}`).set('Host', APP).expect(200);
  return agent
    .post('/reset-password')
    .set('Host', APP)
    .type('form')
    .send({ _csrf: csrfFrom(page.text), token, password });
}

async function signIn(agent, password, account = ACCOUNTS.customer) {
  const page = await agent.get('/login').set('Host', APP).expect(200);
  return agent
    .post('/login')
    .set('Host', APP)
    .type('form')
    .send({ _csrf: csrfFrom(page.text), email: account.email, password });
}

describe('US-AUTH-08 reset a forgotten password', () => {
  before(async () => {
    const { rows } = await query('SELECT current_database() AS name');
    assert.equal(rows[0].name, 'garage_test', 'Identity tests need the garage_test database');
    oldPasswordHash = await hash(OLD_PASSWORD, { type: argon2id });
  });

  beforeEach(async () => {
    app = createApp({ sendMail: fakeSendMail });
    sent.length = 0;
    mailFails = false;
    const { rows } = await query(`SELECT id FROM security_event WHERE user_id = ANY($1::uuid[])`, [
      Object.values(ACCOUNTS).map((a) => a.id),
    ]);
    earlierEvents = rows.map((r) => r.id);
    await resetAccount(ACCOUNTS.customer, {});
    await resetAccount(ACCOUNTS.unverified, { verified: false });
    await resetAccount(ACCOUNTS.staff, { role: 'TECHNICIAN' });
    await resetAccount(ACCOUNTS.disabled, { status: 'DISABLED' });
  });

  after(async () => {
    await query(`DELETE FROM email_token WHERE user_id = ANY($1::uuid[])`, [
      Object.values(ACCOUNTS).map((a) => a.id),
    ]);
    await closePool();
  });

  test('US-AUTH-08 AC1: a customer is emailed a reset link valid for 30 minutes', async () => {
    const res = await requestReset(ACCOUNTS.customer.email);
    assert.equal(res.status, 302);
    assert.equal(res.headers.location, SENT);

    assert.equal(sent.length, 1);
    assert.equal(sent[0].to, ACCOUNTS.customer.email);
    // Built from APP_BASE_URL, never from the request's Host header
    assert.match(sent[0].text, /http:\/\/app\.localhost\/reset-password\?token=[A-Za-z0-9_-]{43}/);
    const [token] = await resetTokens();
    assert.equal(token.lifetime_seconds, 30 * 60); // AD-13
  });

  test('US-AUTH-08 AC1 [Sec]: every email gets the same confirmation, and only active customers are emailed', async () => {
    const emails = [
      ACCOUNTS.customer.email,
      UNKNOWN,
      ACCOUNTS.staff.email,
      ACCOUNTS.disabled.email,
      ACCOUNTS.unverified.email,
    ];
    for (const email of emails) {
      const res = await requestReset(email);
      assert.equal(res.status, 302, email);
      assert.equal(res.headers.location, SENT, email);
    }
    assert.deepEqual(
      sent.map((m) => m.to),
      [ACCOUNTS.customer.email, ACCOUNTS.unverified.email], // EC-35: unverified may reset
    );
    const page = await request(app).get(SENT).set('Host', APP).expect(200);
    assert.match(page.text, /If that address belongs to an account/);
  });

  test('US-AUTH-08 AC1: a failed email still shows the same confirmation', async () => {
    mailFails = true;
    const res = await requestReset(ACCOUNTS.customer.email);
    assert.equal(res.status, 302);
    assert.equal(res.headers.location, SENT);
  });

  test('US-AUTH-08 AC1, NFR-SEC-12: a new request cancels the older link', async () => {
    const first = await emailedToken();
    const second = await emailedToken();
    assert.equal((await setPassword(first)).status, 400);
    assert.equal((await setPassword(second)).status, 302);
  });

  test('US-AUTH-08 AC2: a valid link sets the new password once, then stops working', async () => {
    const token = await emailedToken();
    const res = await setPassword(token);
    assert.equal(res.status, 302);
    assert.equal(res.headers.location, '/reset-password/done');

    assert.equal((await signIn(request.agent(app), NEW_PASSWORD)).headers.location, '/dashboard');
    assert.equal((await signIn(request.agent(app), OLD_PASSWORD)).status, 401);

    const again = await setPassword(token, 'yet-another-long-passphrase');
    assert.equal(again.status, 400);
    assert.match(again.text, /expired or has already been used/);
    assert.equal((await signIn(request.agent(app), NEW_PASSWORD)).headers.location, '/dashboard');
  });

  test('US-AUTH-08 AC2: a reset ends all the customer’s sessions and is logged', async () => {
    const laptop = request.agent(app);
    const phone = request.agent(app);
    for (const agent of [laptop, phone]) {
      await signIn(agent, OLD_PASSWORD);
      await agent.get('/vehicles').set('Host', APP).expect(200);
    }

    await setPassword(await emailedToken());

    for (const agent of [laptop, phone]) {
      await agent.get('/vehicles').set('Host', APP).expect(302).expect('Location', SIGNED_OUT);
    }
    const events = await eventsFor('PASSWORD_CHANGED', ACCOUNTS.customer.id);
    assert.deepEqual(events, [{ portal: 'APP' }]);
  });

  test('US-AUTH-08 AC2: a password that breaks the policy is refused and the link still works', async () => {
    const token = await emailedToken();
    const res = await setPassword(token, 'too-short');
    assert.equal(res.status, 400);
    assert.match(res.text, /at least 12 characters/);
    assert.equal(res.text.includes('too-short'), false); // never re-filled
    assert.equal((await signIn(request.agent(app), OLD_PASSWORD)).headers.location, '/dashboard');

    assert.equal((await setPassword(token)).status, 302); // the link still works
  });

  test('US-AUTH-08 AC2: an expired or made-up link is refused and changes nothing', async () => {
    const token = await emailedToken();
    await query(
      `UPDATE email_token
       SET created_at = now() - interval '31 minutes', expires_at = now() - interval '1 minute'
       WHERE user_id = $1`,
      [ACCOUNTS.customer.id],
    );
    for (const link of [token, 'A'.repeat(43)]) {
      const res = await setPassword(link);
      assert.equal(res.status, 400);
      assert.match(res.text, /expired or has already been used/);
    }
    const badShape = await request(app).get('/reset-password?token=not-a-token').set('Host', APP);
    assert.equal(badShape.status, 400);
    assert.equal((await signIn(request.agent(app), OLD_PASSWORD)).headers.location, '/dashboard');
  });

  test('US-AUTH-08 AC3 [Sec]: reset links are random and stored only as a hash', async () => {
    const first = await emailedToken();
    const second = await emailedToken();
    assert.notEqual(first, second);

    const rows = await resetTokens();
    const stored = rows.map((r) => r.token_hash);
    for (const raw of [first, second]) {
      assert.ok(stored.includes(createHash('sha256').update(raw).digest('hex')));
      assert.equal(stored.includes(raw), false);
    }
  });

  test('US-AUTH-08 AC3 [Sec]: reset requests are limited to 3 per hour per email', async () => {
    for (let i = 1; i <= 3; i += 1) {
      assert.equal((await requestReset(ACCOUNTS.customer.email)).status, 302);
    }
    // Any letter case counts as the same email
    assert.equal((await requestReset('T35-Customer@Test.Invalid')).status, 429);
    assert.equal(sent.length, 3);
    // An unknown email is limited the same way, so a 429 reveals nothing. A fresh app
    // starts the per-IP count (5) again, so only the per-email limit is tested here.
    app = createApp({ sendMail: fakeSendMail });
    for (let i = 1; i <= 3; i += 1) await requestReset(UNKNOWN);
    assert.equal((await requestReset(UNKNOWN)).status, 429);
  });

  test('US-AUTH-08 AC3 [Sec]: reset requests are limited to 5 per hour per IP', async () => {
    for (let i = 1; i <= 5; i += 1) {
      assert.equal((await requestReset(`t35-ip-${i}@test.invalid`)).status, 302);
    }
    assert.equal((await requestReset('t35-ip-6@test.invalid')).status, 429);
  });

  test('US-AUTH-08 [Sec]: opening the link does not use it up, and the page sends no referrer', async () => {
    const token = await emailedToken();
    // Mail scanners open links: a GET only shows the form, with the token in a hidden field
    for (let i = 0; i < 3; i += 1) {
      const page = await request(app).get(`/reset-password?token=${token}`).set('Host', APP);
      assert.equal(page.status, 200);
      assert.match(page.text, new RegExp(`name="token" value="${token}"`));
      assert.equal(page.headers['referrer-policy'], 'no-referrer'); // Helmet
    }
    const [row] = await resetTokens();
    assert.equal(row.used_at, null);
    assert.equal((await setPassword(token)).status, 302);
  });

  test('US-AUTH-08 (EC-34): a request leaves a lockout alone; a successful reset clears it', async () => {
    await query(
      `UPDATE app_user SET failed_login_count = 3, locked_until = now() + interval '15 minutes'
       WHERE id = $1`,
      [ACCOUNTS.customer.id],
    );
    const token = await emailedToken();
    const before = await userRow(ACCOUNTS.customer);
    assert.equal(before.failed_login_count, 3);
    assert.notEqual(before.locked_until, null);

    assert.equal((await setPassword(token)).status, 302);
    const afterReset = await userRow(ACCOUNTS.customer);
    assert.equal(afterReset.failed_login_count, 0);
    assert.equal(afterReset.locked_until, null);
    assert.equal((await signIn(request.agent(app), NEW_PASSWORD)).headers.location, '/dashboard');
  });

  test('US-AUTH-08 (EC-35): an unverified customer can reset, and the reset verifies their email', async () => {
    const token = await emailedToken(ACCOUNTS.unverified);
    assert.equal((await userRow(ACCOUNTS.unverified)).email_verified_at, null); // request: no change
    assert.equal((await setPassword(token)).status, 302);
    assert.notEqual((await userRow(ACCOUNTS.unverified)).email_verified_at, null);
    const res = await signIn(request.agent(app), NEW_PASSWORD, ACCOUNTS.unverified);
    assert.equal(res.headers.location, '/dashboard');
  });

  test('NFR-SEC-08 [Sec]: a reset without the CSRF token is refused', async () => {
    const token = await emailedToken();
    await request(app)
      .post('/reset-password')
      .set('Host', APP)
      .type('form')
      .send({ token, password: NEW_PASSWORD })
      .expect(403);
    assert.equal((await signIn(request.agent(app), OLD_PASSWORD)).headers.location, '/dashboard');
    assert.equal((await setPassword(token)).status, 302); // the link was not used up
  });

  test('NFR-SEC-01 [Sec]: forgot password is only on the customer portal', async () => {
    await request(app).get('/forgot-password').set('Host', 'staff.localhost').expect(404);
    // T-51.3: W-06 is now on the staff portal too, for links the tech admin sends; it
    // accepts only staff accounts' links (see staff/tests/staff-accounts.test.js)
  });
});
