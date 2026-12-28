// T-73.4: break-glass sign-in and sign-out (US-SA-01, US-SA-03, W-43, W-45, AD-09, AD-14,
// EC-52), through the real app and the garage_test database. Codes go to a fake sendMail.
// The accounts have fixed IDs and are reset before each test, not deleted, because the
// security log keeps rows that point at them. Each missing or wrong factor has its own test.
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
const { normaliseRecoveryCode } = await import('../break-glass.js');

const STAFF = 'staff.localhost';
const CHOSEN = 'a-long-unusual-passphrase-t73';
// Made up for these tests: four groups of five from the recovery code alphabet
const OFFLINE_COPY = 'ABCDE-FGHJK-MNPQR-STVWX';
const MAILBOX = 't73-break-glass@test.invalid';
const GENERIC = 'Your email or password is incorrect';
const LOCKED = 'Your account is locked for 15 minutes';

const ACCOUNTS = {
  superAdmin: { id: '00000000-0000-4000-8000-000000000731', email: 't73-super@test.invalid' },
  garageAdmin: { id: '00000000-0000-4000-8000-000000000732', email: 't73-admin@test.invalid' },
  techAdmin: { id: '00000000-0000-4000-8000-000000000733', email: 't73-tech-admin@test.invalid' },
};
const ROLES = { superAdmin: 'SUPER_ADMIN', garageAdmin: 'GARAGE_ADMIN', techAdmin: 'TECH_ADMIN' };

const sent = [];
let passwordHash;
let offlineCopyHash;
let earlierEvents = new Set();

const appWith = (breakGlassEmail = MAILBOX) =>
  createApp({ sendMail: async (email) => void sent.push(email), breakGlassEmail });
let app;

async function resetAccounts() {
  for (const [name, { id, email }] of Object.entries(ACCOUNTS)) {
    const role = ROLES[name];
    await query(
      `INSERT INTO app_user (id, email, password_hash, role, status, email_verified_at,
         recovery_code_hash)
       VALUES ($1, $2, $3, $4, 'ACTIVE', now(), $5)
       ON CONFLICT (id) DO UPDATE
       SET email = EXCLUDED.email, password_hash = EXCLUDED.password_hash, role = EXCLUDED.role,
           status = 'ACTIVE', failed_login_count = 0, locked_until = NULL, last_login_at = NULL,
           recovery_code_hash = EXCLUDED.recovery_code_hash`,
      [id, email, passwordHash, role, role === 'SUPER_ADMIN' ? offlineCopyHash : null],
    );
    await query(
      `INSERT INTO staff_profile (user_id, full_name) VALUES ($1, 'T73 Staff')
       ON CONFLICT DO NOTHING`,
      [id],
    );
  }
  await query(
    `UPDATE email_token SET used_at = now()
     WHERE user_id = ANY ($1::uuid[]) AND purpose = 'SIGN_IN_CODE' AND used_at IS NULL`,
    [Object.values(ACCOUNTS).map((a) => a.id)],
  );
}

async function superAdminRow() {
  const { rows } = await query(
    `SELECT failed_login_count, last_login_at, recovery_code_hash,
            (locked_until IS NOT NULL AND locked_until > now()) AS locked
     FROM app_user WHERE id = $1`,
    [ACCOUNTS.superAdmin.id],
  );
  return rows[0];
}

/** Security event types for the super admin written during the current test, oldest first. */
async function newEvents() {
  const { rows } = await query(
    `SELECT id, event_type AS "eventType", portal FROM security_event
     WHERE user_id = $1 ORDER BY occurred_at, id`,
    [ACCOUNTS.superAdmin.id],
  );
  return rows.filter((r) => !earlierEvents.has(r.id)).map((r) => r.eventType);
}

const csrfFrom = (html) => html.match(/name="_csrf" value="([^"]+)"/)?.[1];
const lastCode = () => sent.at(-1)?.text.match(/sign-in code is (\d{6})/)?.[1];

/** Load a page, then submit its form with the CSRF token. */
async function submit(agent, path, body) {
  const page = await agent.get(path).set('Host', STAFF);
  return agent
    .post(path)
    .set('Host', STAFF)
    .type('form')
    .send({ _csrf: csrfFrom(page.text), ...body });
}

const passwordStep = (agent, password = CHOSEN, email = ACCOUNTS.superAdmin.email) =>
  submit(agent, '/login', { email, password });
const codeStep = (agent, code = lastCode()) => submit(agent, '/login/code', { code });
const recoveryStep = (agent, recoveryCode = OFFLINE_COPY) =>
  submit(agent, '/login/recovery-code', { recoveryCode });

/** All three factors right: a signed-in super admin agent. */
async function signedInSuperAdmin() {
  const agent = request.agent(app);
  await passwordStep(agent);
  await codeStep(agent);
  const res = await recoveryStep(agent);
  assert.equal(res.headers.location, '/restore-access');
  return agent;
}

/** The step failed with the generic message and no super admin session started. */
async function assertRefused(agent, res, message = GENERIC, { signedInBefore = false } = {}) {
  assert.ok([401, 403].includes(res.status), `status ${res.status}`);
  assert.match(res.text, new RegExp(message));
  const page = await agent.get('/restore-access').set('Host', STAFF);
  assert.equal(page.status, 403, 'no super admin session');
  if (!signedInBefore) assert.equal((await superAdminRow()).last_login_at, null);
}

describe('T-73.4 break-glass sign-in (US-SA-01) and sign-out (US-SA-03)', () => {
  before(async () => {
    const { rows } = await query('SELECT current_database() AS name');
    assert.equal(rows[0].name, 'garage_test', 'Identity tests need the garage_test database');
    passwordHash = await hash(CHOSEN, { type: argon2id });
    offlineCopyHash = await hash(normaliseRecoveryCode(OFFLINE_COPY), { type: argon2id });
  });

  beforeEach(async () => {
    app = appWith(); // a new app each test, so the rate limits start at zero
    await resetAccounts();
    sent.length = 0;
    const { rows } = await query('SELECT id FROM security_event WHERE user_id = $1', [
      ACCOUNTS.superAdmin.id,
    ]);
    earlierEvents = new Set(rows.map((r) => r.id));
  });

  after(() => closePool());

  test('US-SA-01 AC1: password, then a code sent to the break-glass mailbox, then the recovery code start a super admin session', async () => {
    const agent = request.agent(app);
    const password = await passwordStep(agent);
    assert.equal(password.headers.location, '/login/code');
    assert.equal(sent.length, 1);
    assert.equal(sent[0].to, MAILBOX, 'the code goes to the break-glass mailbox');
    assert.notEqual(sent[0].to, ACCOUNTS.superAdmin.email);

    const codePage = await agent.get('/login/code').set('Host', STAFF).expect(200);
    assert.match(codePage.text, /break-glass mailbox/);

    const code = await codeStep(agent);
    assert.equal(code.headers.location, '/login/recovery-code');
    const recoveryPage = await agent.get('/login/recovery-code').set('Host', STAFF).expect(200);
    assert.match(recoveryPage.text, /W-43|Enter the recovery code/);

    const recovery = await recoveryStep(agent);
    assert.equal(recovery.headers.location, '/restore-access');
    await agent.get('/restore-access').set('Host', STAFF).expect(200);
    assert.notEqual((await superAdminRow()).last_login_at, null);
  });

  test('US-SA-01 AC1: the recovery code is accepted in lower case and without dashes', async () => {
    const agent = request.agent(app);
    await passwordStep(agent);
    await codeStep(agent);
    const res = await recoveryStep(agent, OFFLINE_COPY.replaceAll('-', '').toLowerCase());
    assert.equal(res.headers.location, '/restore-access');
  });

  test('US-SA-01 AC2 [Sec]: a wrong password fails with the generic message, sends no code and counts', async () => {
    const agent = request.agent(app);
    const res = await passwordStep(agent, 'not-the-right-passphrase');
    await assertRefused(agent, res);
    assert.equal(sent.length, 0);
    assert.equal((await superAdminRow()).failed_login_count, 1);
  });

  test('US-SA-01 AC2 [Sec]: a missing password fails with no code sent', async () => {
    const agent = request.agent(app);
    const res = await passwordStep(agent, '');
    assert.equal(res.status, 400);
    assert.equal(sent.length, 0);
    assert.equal((await agent.get('/restore-access').set('Host', STAFF)).status, 403);
  });

  test('US-SA-01 AC2 [Sec]: a wrong emailed code fails with the generic message, counts and ends the attempt', async () => {
    const agent = request.agent(app);
    await passwordStep(agent);
    const wrong = lastCode() === '000000' ? '111111' : '000000';
    const res = await codeStep(agent, wrong);
    await assertRefused(agent, res);
    assert.doesNotMatch(res.text, /That code is not right/, 'no hint which factor was wrong');
    assert.equal((await superAdminRow()).failed_login_count, 1);
    // The attempt is over: the recovery step cannot be reached
    const step = await agent.get('/login/recovery-code').set('Host', STAFF);
    assert.equal(step.headers.location, '/login');
  });

  test('US-SA-01 AC2 [Sec]: a missing emailed code fails with the generic message and counts', async () => {
    const agent = request.agent(app);
    await passwordStep(agent);
    const res = await codeStep(agent, '');
    await assertRefused(agent, res);
    assert.equal((await superAdminRow()).failed_login_count, 1);
  });

  test('US-SA-01 AC2 [Sec]: a wrong recovery code fails with the generic message and counts', async () => {
    const agent = request.agent(app);
    await passwordStep(agent);
    await codeStep(agent);
    const res = await recoveryStep(agent, 'ZZZZZ-ZZZZZ-ZZZZZ-ZZZZZ');
    await assertRefused(agent, res);
    assert.equal((await superAdminRow()).failed_login_count, 1);
    // Starting again needs a new password and a new code: the old code was used
    assert.equal(
      (await agent.get('/login/recovery-code').set('Host', STAFF)).headers.location,
      '/login',
    );
  });

  test('US-SA-01 AC2 [Sec]: a missing or malformed recovery code fails the same way and counts', async () => {
    for (const [i, typed] of ['', 'not a code', 'ABCDE-FGHJK-MNPQR'].entries()) {
      const agent = request.agent(app);
      await passwordStep(agent);
      await codeStep(agent);
      const res = await recoveryStep(agent, typed);
      await assertRefused(agent, res);
      assert.equal((await superAdminRow()).failed_login_count, i + 1);
    }
  });

  test('US-SA-01 AC2 [Sec]: no step can be skipped', async () => {
    // The recovery step without the password and code steps
    const fresh = request.agent(app);
    const direct = await fresh.get('/login/recovery-code').set('Host', STAFF);
    assert.equal(direct.headers.location, '/login');
    const page = await fresh.get('/login').set('Host', STAFF);
    const forced = await fresh
      .post('/login/recovery-code')
      .set('Host', STAFF)
      .type('form')
      .send({ _csrf: csrfFrom(page.text), recoveryCode: OFFLINE_COPY });
    assert.equal(forced.headers.location, '/login');

    // After the password only: every page, the recovery step included, goes to the code page
    const agent = request.agent(app);
    await passwordStep(agent);
    for (const path of ['/login/recovery-code', '/restore-access', '/']) {
      assert.equal((await agent.get(path).set('Host', STAFF)).headers.location, '/login/code');
    }
    // After the code: only the recovery step answers
    await codeStep(agent);
    for (const path of ['/restore-access', '/', '/login/code', '/change-password']) {
      const res = await agent.get(path).set('Host', STAFF);
      assert.equal(res.headers.location, '/login/recovery-code', path);
    }
    assert.equal((await superAdminRow()).last_login_at, null);
  });

  test('US-SA-01 AC2 [Sec], AD-02: five wrong factors in a row lock the account', async () => {
    for (let i = 0; i < 5; i += 1) {
      const agent = request.agent(app);
      await passwordStep(agent);
      await codeStep(agent);
      await recoveryStep(agent, 'ZZZZZ-ZZZZZ-ZZZZZ-ZZZZZ');
    }
    assert.equal((await superAdminRow()).locked, true);
    // Even all three right factors are refused while locked. A new app, so the sign-in rate
    // limit (5 a minute per account, NFR-SEC-05) is not what refuses it.
    app = appWith();
    const agent = request.agent(app);
    const res = await passwordStep(agent);
    await assertRefused(agent, res, LOCKED);
    assert.ok((await newEvents()).includes('LOCKOUT'));
  });

  test('US-SA-01 AC3 [Sec], AD-14: no code is sent when the break-glass mailbox is not set up', async () => {
    for (const mailbox of ['', '   ']) {
      app = appWith(mailbox);
      const agent = request.agent(app);
      const res = await passwordStep(agent);
      await assertRefused(agent, res);
    }
    assert.equal(sent.length, 0);
  });

  test("US-SA-01 AC3 [Sec], AD-14: no code is sent to a garage admin's or tech admin's mailbox", async () => {
    for (const mailbox of [ACCOUNTS.garageAdmin.email, ACCOUNTS.techAdmin.email.toUpperCase()]) {
      app = appWith(mailbox);
      const agent = request.agent(app);
      const res = await passwordStep(agent);
      await assertRefused(agent, res);
    }
    assert.equal(sent.length, 0, 'a compromised admin mailbox never receives a code');
  });

  test('US-SA-01: Resend code also goes only to the break-glass mailbox', async () => {
    const agent = request.agent(app);
    await passwordStep(agent);
    const page = await agent.get('/login/code').set('Host', STAFF).expect(200);
    const resent = await agent
      .post('/login/code/resend')
      .set('Host', STAFF)
      .type('form')
      .send({ _csrf: csrfFrom(page.text) })
      .expect(200);
    assert.match(resent.text, /break-glass mailbox/);
    assert.equal(sent.length, 2);
    assert.ok(sent.every((m) => m.to === MAILBOX));
    assert.equal((await codeStep(agent)).headers.location, '/login/recovery-code');
  });

  test('US-SA-01 AC4 [Sec]: every super admin sign-in, successful or not, is a security event', async () => {
    const wrong = request.agent(app);
    await passwordStep(wrong, 'not-the-right-passphrase');
    const wrongCode = request.agent(app);
    await passwordStep(wrongCode);
    await codeStep(wrongCode, lastCode() === '000000' ? '111111' : '000000');
    const wrongRecovery = request.agent(app);
    await passwordStep(wrongRecovery);
    await codeStep(wrongRecovery);
    await recoveryStep(wrongRecovery, 'ZZZZZ-ZZZZZ-ZZZZZ-ZZZZZ');
    await signedInSuperAdmin();

    assert.deepEqual(await newEvents(), [
      'LOGIN_FAILED',
      'MFA_FAILED',
      'MFA_FAILED',
      'BREAK_GLASS_LOGIN',
    ]);
  });

  test('US-SA-01 [Sec], ERD §7: the recovery code is never emailed, stored in the session or kept in plain text', async () => {
    await signedInSuperAdmin();
    const typed = normaliseRecoveryCode(OFFLINE_COPY);
    assert.ok(sent.every((m) => !m.text.includes(typed) && !m.text.includes(OFFLINE_COPY)));
    const { rows } = await query('SELECT data::text AS data FROM session WHERE user_id = $1', [
      ACCOUNTS.superAdmin.id,
    ]);
    assert.ok(rows.length > 0);
    assert.ok(rows.every((r) => !r.data.includes(typed) && !r.data.includes(OFFLINE_COPY)));
    assert.match((await superAdminRow()).recovery_code_hash, /^\$argon2id\$/);
  });

  test('US-SA-03 AC1, AD-09: at sign-out the recovery code is replaced and the new one is shown once (W-45)', async () => {
    const agent = await signedInSuperAdmin();
    const oldHash = (await superAdminRow()).recovery_code_hash;
    const home = await agent.get('/restore-access').set('Host', STAFF).expect(200);
    const out = await agent
      .post('/logout')
      .set('Host', STAFF)
      .type('form')
      .send({ _csrf: csrfFrom(home.text) })
      .expect(200);

    assert.match(out.headers['cache-control'], /no-store/);
    const shown = out.text.match(/id="new-recovery-code">([^<]+)</)?.[1];
    assert.match(shown, /^[A-Z2-9]{5}(?:-[A-Z2-9]{5}){3}$/);
    assert.notEqual(shown, OFFLINE_COPY);
    assert.match(out.text, /I have stored it offline/);
    assert.doesNotMatch(out.text, /action="\/logout"/, 'signed out: no Sign out button');

    const newHash = (await superAdminRow()).recovery_code_hash;
    assert.notEqual(newHash, oldHash);
    assert.match(newHash, /^\$argon2id\$/);
    assert.ok(!newHash.includes(normaliseRecoveryCode(shown)));

    // The session is over, and the page cannot be fetched again
    assert.equal((await agent.get('/restore-access').set('Host', STAFF)).status, 403);

    // The old code no longer works; the new one does
    const old = request.agent(app);
    await passwordStep(old);
    await codeStep(old);
    await assertRefused(old, await recoveryStep(old, OFFLINE_COPY), GENERIC, {
      signedInBefore: true,
    });
    await resetLockoutOnly();
    const fresh = request.agent(app);
    await passwordStep(fresh);
    await codeStep(fresh);
    assert.equal((await recoveryStep(fresh, shown)).headers.location, '/restore-access');
  });

  test('US-SA-03 AC1: other staff sign out as before, and the recovery code is unchanged', async () => {
    const unchanged = (await superAdminRow()).recovery_code_hash;
    const agent = request.agent(app);
    const cancel = await passwordStep(agent);
    assert.equal(cancel.headers.location, '/login/code');
    const page = await agent.get('/login/code').set('Host', STAFF);
    const out = await agent
      .post('/logout')
      .set('Host', STAFF)
      .type('form')
      .send({ _csrf: csrfFrom(page.text) });
    assert.equal(out.headers.location, '/login', 'cancelling break glass shows no new code');
    assert.equal((await superAdminRow()).recovery_code_hash, unchanged);
  });
});

/** After a deliberate failure: clear the failure count only, keeping the new code. */
async function resetLockoutOnly() {
  await query(
    'UPDATE app_user SET failed_login_count = 0, locked_until = NULL, last_login_at = NULL WHERE id = $1',
    [ACCOUNTS.superAdmin.id],
  );
}
