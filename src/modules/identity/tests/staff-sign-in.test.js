// US-AUTH-03 (application user stories), W-22, W-23, NFR-SEC-07, MS-APP-12, MS-APP-13,
// AD-02 and AD-13, through the real app and the garage_test database. Emails go to a fake
// sendMail, so each test can read its code. The test accounts have fixed IDs and are reset
// before each test, not deleted, because the security log keeps rows that point at them.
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

const STAFF = 'staff.localhost';
const PASSWORD = 'a-long-unusual-passphrase';
const ACCOUNTS = {
  admin: { id: '00000000-0000-4000-8000-000000000331', email: 't33-admin@test.invalid' },
  technician: { id: '00000000-0000-4000-8000-000000000332', email: 't33-tech@test.invalid' },
  disabled: { id: '00000000-0000-4000-8000-000000000333', email: 't33-disabled@test.invalid' },
  superAdmin: { id: '00000000-0000-4000-8000-000000000334', email: 't33-super@test.invalid' },
  customer: { id: '00000000-0000-4000-8000-000000000335', email: 't33-customer@test.invalid' },
};
const ROLES = {
  admin: 'GARAGE_ADMIN',
  technician: 'TECHNICIAN',
  disabled: 'TECHNICIAN',
  superAdmin: 'SUPER_ADMIN',
  customer: 'CUSTOMER',
};
const GENERIC = 'Your email or password is incorrect';

const sent = [];
let app;
let passwordHash;
let earlierEvents = new Set();

async function resetAccounts() {
  for (const [name, { id, email }] of Object.entries(ACCOUNTS)) {
    const role = ROLES[name];
    await query(
      `INSERT INTO app_user (id, email, password_hash, role, status, email_verified_at)
       VALUES ($1, $2, $3, $4, $5, now())
       ON CONFLICT (id) DO UPDATE
       SET email = EXCLUDED.email, password_hash = EXCLUDED.password_hash, role = EXCLUDED.role,
           status = EXCLUDED.status, failed_login_count = 0, locked_until = NULL,
           last_login_at = NULL`,
      [id, email, passwordHash, role, name === 'disabled' ? 'DISABLED' : 'ACTIVE'],
    );
    if (role === 'CUSTOMER') {
      await query(
        `INSERT INTO customer_profile (user_id, full_name, phone_number)
         VALUES ($1, 'T33 Customer', '+447700900335') ON CONFLICT DO NOTHING`,
        [id],
      );
    } else {
      await query(
        `INSERT INTO staff_profile (user_id, full_name) VALUES ($1, 'T33 Staff')
         ON CONFLICT DO NOTHING`,
        [id],
      );
    }
  }
  await query(
    `UPDATE email_token SET used_at = now()
     WHERE user_id = ANY ($1::uuid[]) AND purpose = 'SIGN_IN_CODE' AND used_at IS NULL`,
    [Object.values(ACCOUNTS).map((a) => a.id)],
  );
}

async function userRow(id) {
  const { rows } = await query(
    `SELECT failed_login_count, last_login_at,
            (locked_until IS NOT NULL AND locked_until > now()) AS locked
     FROM app_user WHERE id = $1`,
    [id],
  );
  return rows[0];
}

/** Security event types for this account written during the current test. */
async function newEvents(userId) {
  const { rows } = await query(
    `SELECT id, event_type AS "eventType", portal FROM security_event WHERE user_id = $1`,
    [userId],
  );
  return rows.filter((r) => !earlierEvents.has(r.id));
}

function csrfFrom(html) {
  return html.match(/name="_csrf" value="([^"]+)"/)?.[1];
}

/** The code in the latest email to this address. */
function lastCodeFor(email) {
  const message = sent.findLast((m) => m.to === email);
  return message?.text.match(/sign-in code is (\d{6})/)?.[1];
}

function sidFrom(res) {
  return res.headers['set-cookie']?.find((c) => c.startsWith('sid='))?.split(';')[0];
}

/** W-22: open the staff sign-in page and submit email and password. */
async function passwordStep(agent, { email }, password = PASSWORD) {
  const page = await agent.get('/login').set('Host', STAFF).expect(200);
  return agent
    .post('/login')
    .set('Host', STAFF)
    .type('form')
    .send({ _csrf: csrfFrom(page.text), email, password });
}

/** W-23: submit a code on the code page. */
async function codeStep(agent, code) {
  const page = await agent.get('/login/code').set('Host', STAFF).expect(200);
  return agent
    .post('/login/code')
    .set('Host', STAFF)
    .type('form')
    .send({ _csrf: csrfFrom(page.text), code });
}

async function openCodes(userId) {
  const { rows } = await query(
    `SELECT token_hash, failed_attempts,
            extract(epoch FROM expires_at - created_at)::int AS lifetime_seconds
     FROM email_token WHERE user_id = $1 AND purpose = 'SIGN_IN_CODE' AND used_at IS NULL`,
    [userId],
  );
  return rows;
}

describe('US-AUTH-03 staff sign-in with an emailed code', () => {
  before(async () => {
    const { rows } = await query('SELECT current_database() AS name');
    assert.equal(rows[0].name, 'garage_test', 'Identity tests need the garage_test database');
    passwordHash = await hash(PASSWORD, { type: argon2id });
  });

  beforeEach(async () => {
    // A new app for each test, so the NFR-SEC-05 rate limits start at zero (T-37.2)
    app = createApp({ sendMail: async (email) => void sent.push(email) });
    await resetAccounts();
    sent.length = 0;
    const { rows } = await query('SELECT id FROM security_event WHERE user_id = ANY ($1::uuid[])', [
      Object.values(ACCOUNTS).map((a) => a.id),
    ]);
    earlierEvents = new Set(rows.map((r) => r.id));
  });

  after(() => closePool());

  test('US-AUTH-03 AC1: the right password emails a 6-digit code, valid 10 minutes, stored only as a hash', async () => {
    const agent = request.agent(app);
    const res = await passwordStep(agent, ACCOUNTS.admin);
    assert.equal(res.status, 302);
    assert.equal(res.headers.location, '/login/code');

    assert.equal(sent.length, 1);
    assert.equal(sent[0].to, ACCOUNTS.admin.email);
    const code = lastCodeFor(ACCOUNTS.admin.email);
    assert.match(code, /^\d{6}$/);

    const [stored] = await openCodes(ACCOUNTS.admin.id);
    assert.equal(stored.lifetime_seconds, 600);
    assert.equal(stored.token_hash.includes(code), false);
    assert.match(stored.token_hash, /^\$argon2id\$/);
  });

  test('US-AUTH-03 AC1: the right code starts a session with the account role only', async () => {
    const agent = request.agent(app);
    await passwordStep(agent, ACCOUNTS.technician);
    const res = await codeStep(agent, lastCodeFor(ACCOUNTS.technician.email));
    assert.equal(res.status, 302);
    assert.equal(res.headers.location, '/');

    const home = await agent.get('/').set('Host', STAFF).expect(200);
    assert.match(home.text, /You are signed in/);

    const row = await userRow(ACCOUNTS.technician.id);
    assert.equal(row.failed_login_count, 0);
    assert.notEqual(row.last_login_at, null);
    const signInEvents = await newEvents(ACCOUNTS.technician.id);
    assert.deepEqual(
      signInEvents.map((e) => [e.eventType, e.portal]),
      [['LOGIN_SUCCESS', 'STAFF']],
    );

    // A technician is not a garage admin (NFR-SEC-01): refused, and the refusal is logged
    await agent.get('/settings').set('Host', STAFF).expect(403);
    const denied = (await newEvents(ACCOUNTS.technician.id)).filter(
      (e) => e.eventType === 'ACCESS_DENIED',
    );
    assert.equal(denied.length, 1);
  });

  test('NFR-SEC-04 [Sec]: the session ID changes after the password and again after the code', async () => {
    const agent = request.agent(app);
    const first = await agent.get('/login').set('Host', STAFF).expect(200);
    const afterPassword = await passwordStep(agent, ACCOUNTS.admin);
    const afterCode = await codeStep(agent, lastCodeFor(ACCOUNTS.admin.email));
    const ids = [sidFrom(first), sidFrom(afterPassword), sidFrom(afterCode)];
    assert.equal(ids.every(Boolean), true);
    assert.equal(new Set(ids).size, 3);
  });

  test('US-AUTH-03 AC2 [Sec]: a wrong code fails and counts toward lockout', async () => {
    const agent = request.agent(app);
    await passwordStep(agent, ACCOUNTS.admin);
    const right = lastCodeFor(ACCOUNTS.admin.email);
    const wrong = right === '000000' ? '000001' : '000000';

    const res = await codeStep(agent, wrong);
    assert.equal(res.status, 401);
    assert.match(res.text, /That code is not right/);
    assert.equal((await userRow(ACCOUNTS.admin.id)).failed_login_count, 1);
    assert.equal((await openCodes(ACCOUNTS.admin.id))[0].failed_attempts, 1);
    const events = await newEvents(ACCOUNTS.admin.id);
    assert.deepEqual(
      events.map((e) => [e.eventType, e.portal]),
      [['MFA_FAILED', 'STAFF']],
    );
  });

  test('US-AUTH-03 AC2 [Sec], NFR-SEC-07: an expired code is rejected', async () => {
    const agent = request.agent(app);
    await passwordStep(agent, ACCOUNTS.admin);
    await query(
      `UPDATE email_token
       SET created_at = now() - interval '11 minutes', expires_at = now() - interval '1 minute'
       WHERE user_id = $1 AND purpose = 'SIGN_IN_CODE' AND used_at IS NULL`,
      [ACCOUNTS.admin.id],
    );
    const res = await codeStep(agent, lastCodeFor(ACCOUNTS.admin.email));
    assert.equal(res.status, 401);
    assert.match(res.text, /expired or been replaced/);
    assert.equal((await userRow(ACCOUNTS.admin.id)).failed_login_count, 1);
  });

  test('NFR-SEC-07 [Sec]: a used code cannot be used again', async () => {
    const first = request.agent(app);
    await passwordStep(first, ACCOUNTS.admin);
    const usedCode = lastCodeFor(ACCOUNTS.admin.email);
    await codeStep(first, usedCode);

    // A second sign-in gets a new code; the old one no longer works
    const second = request.agent(app);
    await passwordStep(second, ACCOUNTS.admin);
    const fresh = lastCodeFor(ACCOUNTS.admin.email);
    if (fresh !== usedCode) {
      const res = await codeStep(second, usedCode);
      assert.equal(res.status, 401);
    }
    await codeStep(second, fresh).then((res) => assert.equal(res.headers.location, '/'));
  });

  test('US-AUTH-03 AC2 [Sec]: requesting a new code cancels the previous one', async () => {
    const agent = request.agent(app);
    await passwordStep(agent, ACCOUNTS.admin);
    const oldCode = lastCodeFor(ACCOUNTS.admin.email);

    const page = await agent.get('/login/code').set('Host', STAFF);
    const resent = await agent
      .post('/login/code/resend')
      .set('Host', STAFF)
      .type('form')
      .send({ _csrf: csrfFrom(page.text) })
      .expect(200);
    assert.match(resent.text, /We have sent you a new code/);
    assert.equal(sent.length, 2);
    assert.equal((await openCodes(ACCOUNTS.admin.id)).length, 1);
    const newCode = lastCodeFor(ACCOUNTS.admin.email);

    if (newCode !== oldCode) {
      assert.equal((await codeStep(agent, oldCode)).status, 401);
    }
    assert.equal((await codeStep(agent, newCode)).headers.location, '/');
  });

  test('MS-APP-13 [Sec], AD-02: five wrong codes lock the account, and the code stops working', async () => {
    const agent = request.agent(app);
    await passwordStep(agent, ACCOUNTS.admin);
    const right = lastCodeFor(ACCOUNTS.admin.email);
    const wrong = right === '000000' ? '000001' : '000000';

    for (let i = 0; i < 4; i += 1) assert.equal((await codeStep(agent, wrong)).status, 401);
    const fifth = await codeStep(agent, wrong);
    assert.equal(fifth.status, 403);
    assert.match(fifth.text, /locked for 15 minutes/);
    assert.equal((await userRow(ACCOUNTS.admin.id)).locked, true);
    assert.equal((await openCodes(ACCOUNTS.admin.id)).length, 0);
    const types = (await newEvents(ACCOUNTS.admin.id)).map((e) => e.eventType);
    assert.equal(types.filter((t) => t === 'MFA_FAILED').length, 5);
    assert.equal(types.filter((t) => t === 'LOCKOUT').length, 1);

    // Even the right password is now refused, and no code is sent
    const again = await passwordStep(request.agent(app), ACCOUNTS.admin);
    assert.equal(again.status, 403);
    assert.equal(sent.length, 1);
  });

  test('MS-APP-13 [Sec]: entering the password again does not reset the wrong-code count', async () => {
    const agent = request.agent(app);
    await passwordStep(agent, ACCOUNTS.admin);
    const wrongFor = (code) => (code === '000000' ? '000001' : '000000');
    for (let i = 0; i < 4; i += 1) {
      await codeStep(agent, wrongFor(lastCodeFor(ACCOUNTS.admin.email)));
    }

    const restart = request.agent(app);
    assert.equal((await passwordStep(restart, ACCOUNTS.admin)).status, 302);
    const res = await codeStep(restart, wrongFor(lastCodeFor(ACCOUNTS.admin.email)));
    assert.equal(res.status, 403);
    assert.equal((await userRow(ACCOUNTS.admin.id)).locked, true);
  });

  test('US-AUTH-03 AC3 [Sec]: a disabled account gets the generic message and no code', async () => {
    const res = await passwordStep(request.agent(app), ACCOUNTS.disabled);
    assert.equal(res.status, 401);
    assert.match(res.text, new RegExp(GENERIC));
    assert.equal(sent.length, 0);
  });

  test('US-AUTH-03 AC4 [Sec]: customer details at the staff portal get the generic message', async () => {
    const customer = await passwordStep(request.agent(app), ACCOUNTS.customer);
    assert.equal(customer.status, 401);
    assert.match(customer.text, new RegExp(GENERIC));

    const unknown = await passwordStep(request.agent(app), { email: 't33-nobody@test.invalid' });
    assert.equal(unknown.status, 401);
    assert.match(unknown.text, new RegExp(GENERIC));

    const wrongPassword = await passwordStep(
      request.agent(app),
      ACCOUNTS.admin,
      'not-the-password!',
    );
    assert.equal(wrongPassword.status, 401);
    assert.match(wrongPassword.text, new RegExp(GENERIC));
    assert.equal(sent.length, 0);
  });

  test('US-SA-01 [Sec]: the super admin cannot sign in with password and code alone', async () => {
    // T-73.4: the code goes to the break-glass mailbox, and an accepted code only leads to the
    // recovery code step (break-glass.test.js covers the rest)
    const MAILBOX = 't33-break-glass@test.invalid';
    app = createApp({ sendMail: async (email) => void sent.push(email), breakGlassEmail: MAILBOX });
    const agent = request.agent(app);
    const res = await passwordStep(agent, ACCOUNTS.superAdmin);
    assert.equal(res.headers.location, '/login/code');
    assert.equal(sent.length, 1);
    assert.equal(sent[0].to, MAILBOX, 'never the account email');
    const code = sent[0].text.match(/sign-in code is (\d{6})/)[1];

    const accepted = await codeStep(agent, code);
    assert.equal(accepted.headers.location, '/login/recovery-code');
    const home = await agent.get('/').set('Host', STAFF);
    assert.equal(home.headers.location, '/login/recovery-code', 'no session yet');
    assert.equal((await userRow(ACCOUNTS.superAdmin.id)).last_login_at, null);
  });

  test('US-AUTH-03 AC5 [Sec], MS-APP-12: before the code, every other staff page goes to the code page', async () => {
    const agent = request.agent(app);
    await passwordStep(agent, ACCOUNTS.admin);
    for (const path of ['/', '/settings', '/login', '/vehicles', '/change-password']) {
      const res = await agent.get(path).set('Host', STAFF);
      assert.equal(res.status, 302, path);
      assert.equal(res.headers.location, '/login/code', path);
    }
  });

  test('W-23: the code page without the password step goes back to sign in', async () => {
    const res = await request(app).get('/login/code').set('Host', STAFF).expect(302);
    assert.equal(res.headers.location, '/login');
  });

  test('W-23: a code that is not 6 digits is refused without counting toward lockout', async () => {
    const agent = request.agent(app);
    await passwordStep(agent, ACCOUNTS.admin);
    const res = await codeStep(agent, '12345');
    assert.equal(res.status, 400);
    assert.match(res.text, /Enter the 6-digit code/);
    assert.equal((await userRow(ACCOUNTS.admin.id)).failed_login_count, 0);
  });

  test('W-23: spaces in the code are ignored', async () => {
    const agent = request.agent(app);
    await passwordStep(agent, ACCOUNTS.admin);
    const code = lastCodeFor(ACCOUNTS.admin.email);
    const res = await codeStep(agent, `${code.slice(0, 3)} ${code.slice(3)}`);
    assert.equal(res.headers.location, '/');
  });

  test('US-AUTH-05: staff sign-out ends the session', async () => {
    const agent = request.agent(app);
    await passwordStep(agent, ACCOUNTS.admin);
    await codeStep(agent, lastCodeFor(ACCOUNTS.admin.email));
    const home = await agent.get('/').set('Host', STAFF).expect(200);
    await agent
      .post('/logout')
      .set('Host', STAFF)
      .type('form')
      .send({ _csrf: csrfFrom(home.text) })
      .expect(302);
    const signedOut = await agent.get('/').set('Host', STAFF).expect(200);
    assert.doesNotMatch(signedOut.text, /You are signed in/);
  });

  test('NFR-SEC-08 [Sec]: the code form without the CSRF token is refused', async () => {
    const agent = request.agent(app);
    await passwordStep(agent, ACCOUNTS.admin);
    await agent
      .post('/login/code')
      .set('Host', STAFF)
      .type('form')
      .send({ code: lastCodeFor(ACCOUNTS.admin.email) })
      .expect(403);
  });

  test('NFR-SEC-01 [Sec]: the code page is only on the staff portal', async () => {
    await request(app).get('/login/code').set('Host', 'app.localhost').expect(404);
  });
});
