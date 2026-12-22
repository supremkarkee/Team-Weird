// US-AUTH-04 (application user stories), W-24, AD-01, AD-03 and NFR-SEC-12, through the
// real app and the garage_test database. Emails go to a fake sendMail, so each test can
// read its link. The test accounts have fixed IDs and are reset before each test, not
// deleted, because the security log keeps rows that point at them.
import assert from 'node:assert/strict';
import { after, before, beforeEach, describe, test } from 'node:test';
import request from 'supertest';

process.env.APP_BASE_URL = 'http://app.localhost';
process.env.STAFF_BASE_URL = 'http://staff.localhost';
process.env.SESSION_SECRET ??= 'test-only-session-value';
process.env.NODE_ENV = 'development'; // plain-HTTP cookies for supertest

const { createApp } = await import('../../../app.js');
const { query, closePool } = await import('../../../shared/db.js');
const { sendStaffActivation } = await import('../activation-service.js');
const { hashEmailToken } = await import('../email-tokens.js');

const STAFF = 'staff.localhost';
// Made-up test passwords. Kept in constants with plain names so the secret scanner
// (gitleaks) does not read them as leaked keys.
const CHOSEN = 'my-own-staff-passphrase';
const ON_COMMON_LIST = 'qwerty123456'; // on the AD-01 common-password list
const ACCOUNTS = {
  technician: { id: '00000000-0000-4000-8000-000000000341', email: 't34-tech@test.invalid' },
  disabled: { id: '00000000-0000-4000-8000-000000000342', email: 't34-disabled@test.invalid' },
  customer: { id: '00000000-0000-4000-8000-000000000343', email: 't34-customer@test.invalid' },
  superAdmin: { id: '00000000-0000-4000-8000-000000000344', email: 't34-super@test.invalid' },
};
const ROLES = {
  technician: 'TECHNICIAN',
  disabled: 'TECHNICIAN',
  customer: 'CUSTOMER',
  superAdmin: 'SUPER_ADMIN',
};

const sent = [];
const fakeSendMail = async (email) => void sent.push(email);
let app;
let earlierEvents = new Set();

/** New staff have no password until they activate (US-AUTH-04). */
async function resetAccounts() {
  for (const [name, { id, email }] of Object.entries(ACCOUNTS)) {
    const role = ROLES[name];
    await query(
      `INSERT INTO app_user (id, email, password_hash, role, status, email_verified_at)
       VALUES ($1, $2, NULL, $3, $4, now())
       ON CONFLICT (id) DO UPDATE
       SET email = EXCLUDED.email, password_hash = NULL, role = EXCLUDED.role,
           status = EXCLUDED.status, failed_login_count = 0, locked_until = NULL`,
      [id, email, role, name === 'disabled' ? 'DISABLED' : 'ACTIVE'],
    );
    if (role === 'CUSTOMER') {
      await query(
        `INSERT INTO customer_profile (user_id, full_name, phone_number)
         VALUES ($1, 'T34 Customer', '+447700900343') ON CONFLICT DO NOTHING`,
        [id],
      );
    } else {
      await query(
        `INSERT INTO staff_profile (user_id, full_name) VALUES ($1, 'T34 Staff')
         ON CONFLICT DO NOTHING`,
        [id],
      );
    }
  }
  await query(
    `UPDATE email_token SET used_at = now()
     WHERE user_id = ANY ($1::uuid[]) AND used_at IS NULL`,
    [Object.values(ACCOUNTS).map((a) => a.id)],
  );
}

/** The token in the latest activation email to this address. */
function lastTokenFor(email) {
  const message = sent.findLast((m) => m.to === email);
  const link = message?.text.match(/(http:\/\/staff\.localhost\/activate\?token=\S+)/)?.[1];
  return link && new URL(link).searchParams.get('token');
}

function csrfFrom(html) {
  return html.match(/name="_csrf" value="([^"]+)"/)?.[1];
}

/**
 * W-24: open the link and submit a password. A dead link's page has no form, so the
 * CSRF token then comes from the sign-in page in the same session: the POST still
 * reaches the activation code, which must refuse the link itself.
 */
async function activate(agent, token, password = CHOSEN) {
  const page = await agent.get(`/activate?token=${encodeURIComponent(token)}`).set('Host', STAFF);
  const csrf = csrfFrom(page.text) ?? csrfFrom((await agent.get('/login').set('Host', STAFF)).text);
  const res = await agent
    .post('/activate')
    .set('Host', STAFF)
    .type('form')
    .send({ _csrf: csrf, token, password });
  return { page, res };
}

async function passwordHashOf(id) {
  const { rows } = await query('SELECT password_hash FROM app_user WHERE id = $1', [id]);
  return rows[0].password_hash;
}

async function newEvents(userId) {
  const { rows } = await query(
    `SELECT id, event_type AS "eventType", portal FROM security_event WHERE user_id = $1`,
    [userId],
  );
  return rows.filter((r) => !earlierEvents.has(r.id));
}

describe('US-AUTH-04 activate my staff account', () => {
  before(async () => {
    const { rows } = await query('SELECT current_database() AS name');
    assert.equal(rows[0].name, 'garage_test', 'Identity tests need the garage_test database');
  });

  beforeEach(async () => {
    // A new app for each test, so the NFR-SEC-05 rate limits start at zero (T-37.2)
    app = createApp({ sendMail: fakeSendMail });
    await resetAccounts();
    sent.length = 0;
    const { rows } = await query('SELECT id FROM security_event WHERE user_id = ANY ($1::uuid[])', [
      Object.values(ACCOUNTS).map((a) => a.id),
    ]);
    earlierEvents = new Set(rows.map((r) => r.id));
  });

  after(() => closePool());

  test('US-AUTH-04 AC1: the activation email links to the staff portal; only a hash is stored, valid 72 hours', async () => {
    assert.deepEqual(
      await sendStaffActivation(ACCOUNTS.technician.id, { sendMail: fakeSendMail }),
      {
        sent: true,
      },
    );
    assert.equal(sent.length, 1);
    assert.equal(sent[0].to, ACCOUNTS.technician.email);
    const token = lastTokenFor(ACCOUNTS.technician.email);
    assert.match(token, /^[A-Za-z0-9_-]{43}$/);

    const { rows } = await query(
      `SELECT token_hash, extract(epoch FROM expires_at - created_at)::int AS lifetime_seconds
       FROM email_token WHERE user_id = $1 AND purpose = 'STAFF_ACTIVATION' AND used_at IS NULL`,
      [ACCOUNTS.technician.id],
    );
    assert.equal(rows.length, 1);
    assert.equal(rows[0].token_hash, hashEmailToken(token));
    assert.notEqual(rows[0].token_hash, token);
    assert.equal(rows[0].lifetime_seconds, 72 * 60 * 60);
  });

  test('US-AUTH-04 AC1: opening the link and setting a password activates the account', async () => {
    await sendStaffActivation(ACCOUNTS.technician.id, { sendMail: fakeSendMail });
    const agent = request.agent(app);
    const { page, res } = await activate(agent, lastTokenFor(ACCOUNTS.technician.email));

    assert.equal(page.status, 200);
    assert.match(page.text, /<h1>Set your password<\/h1>/);
    assert.equal(res.status, 302);
    assert.equal(res.headers.location, '/activate/done');
    const done = await agent.get('/activate/done').set('Host', STAFF).expect(200);
    assert.match(done.text, /Your password is set/);

    const stored = await passwordHashOf(ACCOUNTS.technician.id);
    assert.match(stored, /^\$argon2id\$/);
    assert.equal(stored.includes(CHOSEN), false);
    const types = (await newEvents(ACCOUNTS.technician.id)).map((e) => [e.eventType, e.portal]);
    assert.deepEqual(types, [['PASSWORD_CHANGED', 'STAFF']]);
  });

  test('US-AUTH-04 AC1: afterwards I sign in with my password and an emailed code (T-33.2)', async () => {
    await sendStaffActivation(ACCOUNTS.technician.id, { sendMail: fakeSendMail });
    await activate(request.agent(app), lastTokenFor(ACCOUNTS.technician.email));

    const agent = request.agent(app);
    const login = await agent.get('/login').set('Host', STAFF);
    const res = await agent
      .post('/login')
      .set('Host', STAFF)
      .type('form')
      .send({
        _csrf: csrfFrom(login.text),
        email: ACCOUNTS.technician.email,
        password: CHOSEN,
      });
    assert.equal(res.headers.location, '/login/code');
    assert.match(sent.at(-1).subject, /sign-in code/);
  });

  test('US-AUTH-04 AC2 [Sec]: a used link no longer works', async () => {
    await sendStaffActivation(ACCOUNTS.technician.id, { sendMail: fakeSendMail });
    const token = lastTokenFor(ACCOUNTS.technician.email);
    await activate(request.agent(app), token);
    const firstHash = await passwordHashOf(ACCOUNTS.technician.id);

    const { page, res } = await activate(request.agent(app), token, 'someone-elses-passphrase');
    assert.equal(page.status, 400);
    assert.match(page.text, /expired or has already been used/);
    assert.equal(res.status, 400);
    assert.equal(await passwordHashOf(ACCOUNTS.technician.id), firstHash);
  });

  test('US-AUTH-04 AC2 [Sec], AD-03: a link older than 72 hours no longer works', async () => {
    await sendStaffActivation(ACCOUNTS.technician.id, { sendMail: fakeSendMail });
    await query(
      `UPDATE email_token
       SET created_at = now() - interval '73 hours', expires_at = now() - interval '1 hour'
       WHERE user_id = $1 AND purpose = 'STAFF_ACTIVATION' AND used_at IS NULL`,
      [ACCOUNTS.technician.id],
    );
    const { page, res } = await activate(
      request.agent(app),
      lastTokenFor(ACCOUNTS.technician.email),
    );
    assert.equal(page.status, 400);
    assert.match(page.text, /expired or has already been used/);
    assert.equal(res.status, 400);
    assert.equal(await passwordHashOf(ACCOUNTS.technician.id), null);
  });

  test('US-AUTH-04 AC2 [Sec], EC-36: after two links are sent, the first is refused and the second works', async () => {
    await sendStaffActivation(ACCOUNTS.technician.id, { sendMail: fakeSendMail });
    const firstToken = lastTokenFor(ACCOUNTS.technician.email);
    await sendStaffActivation(ACCOUNTS.technician.id, { sendMail: fakeSendMail });
    const secondToken = lastTokenFor(ACCOUNTS.technician.email);
    assert.notEqual(firstToken, secondToken);

    // The second link cancelled the first: only one is still open
    const { rows } = await query(
      `SELECT count(*)::int AS open FROM email_token
       WHERE user_id = $1 AND purpose = 'STAFF_ACTIVATION' AND used_at IS NULL`,
      [ACCOUNTS.technician.id],
    );
    assert.equal(rows[0].open, 1);

    const first = await activate(request.agent(app), firstToken);
    assert.equal(first.page.status, 400);
    assert.match(first.page.text, /expired or has already been used/);
    assert.equal(first.res.status, 400);
    assert.equal(await passwordHashOf(ACCOUNTS.technician.id), null);

    assert.equal((await activate(request.agent(app), secondToken)).res.status, 302);
  });

  test('AD-01: a short or common password is refused with the reason, and the link still works', async () => {
    await sendStaffActivation(ACCOUNTS.technician.id, { sendMail: fakeSendMail });
    const token = lastTokenFor(ACCOUNTS.technician.email);

    const short = await activate(request.agent(app), token, 'too-short');
    assert.equal(short.res.status, 400);
    assert.match(short.res.text, /at least 12 characters/);

    const common = await activate(request.agent(app), token, ON_COMMON_LIST);
    assert.equal(common.res.status, 400);
    assert.match(common.res.text, /too common/);
    assert.equal(await passwordHashOf(ACCOUNTS.technician.id), null);

    assert.equal((await activate(request.agent(app), token)).res.status, 302);
  });

  test('US-AUTH-04 [Sec]: a disabled account cannot be activated, even with an open link', async () => {
    await query(`UPDATE app_user SET status = 'ACTIVE' WHERE id = $1`, [ACCOUNTS.disabled.id]);
    await sendStaffActivation(ACCOUNTS.disabled.id, { sendMail: fakeSendMail });
    await query(`UPDATE app_user SET status = 'DISABLED' WHERE id = $1`, [ACCOUNTS.disabled.id]);

    const { page, res } = await activate(request.agent(app), lastTokenFor(ACCOUNTS.disabled.email));
    assert.equal(page.status, 400);
    assert.equal(res.status, 400);
    assert.equal(await passwordHashOf(ACCOUNTS.disabled.id), null);
  });

  test('US-AUTH-04: an unknown account gets no link (who may get one is decided by T-51)', async () => {
    await assert.rejects(
      sendStaffActivation('00000000-0000-4000-8000-000000000349', { sendMail: fakeSendMail }),
      TypeError,
    );
    assert.equal(sent.length, 0);
  });

  test('US-AUTH-04 AC2 [Sec]: a made-up or malformed link is refused', async () => {
    for (const token of ['not-a-token', 'A'.repeat(43), '']) {
      const res = await request(app)
        .get(`/activate?token=${encodeURIComponent(token)}`)
        .set('Host', STAFF);
      assert.equal(res.status, 400, token);
      assert.match(res.text, /expired or has already been used/);
    }
  });

  test('NFR-SEC-08 [Sec]: setting the password without the CSRF token is refused', async () => {
    await sendStaffActivation(ACCOUNTS.technician.id, { sendMail: fakeSendMail });
    await request(app)
      .post('/activate')
      .set('Host', STAFF)
      .type('form')
      .send({ token: lastTokenFor(ACCOUNTS.technician.email), password: CHOSEN })
      .expect(403);
    assert.equal(await passwordHashOf(ACCOUNTS.technician.id), null);
  });

  test('NFR-SEC-01 [Sec]: activation is only on the staff portal', async () => {
    await request(app).get('/activate').set('Host', 'app.localhost').expect(404);
  });
});
