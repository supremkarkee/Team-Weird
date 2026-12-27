// T-71.4: W-41 Logs (US-STF-05, ERD §7, EC-50), through the real app on a schema of the test's
// own on garage_test. The copied log tables have no append-only trigger, so beforeEach can
// empty them; the real tables keep theirs (migrations/1796863950572_logging.sql).
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { after, before, beforeEach, test } from 'node:test';
import request from 'supertest';
import { signInAs } from '../../../../tests/helpers/sign-in-as.js';
import { createOwnSchema } from '../../bookings/tests/helpers/own-schema.js';

process.env.NODE_ENV = 'development'; // plain-HTTP cookies for supertest
const own = await createOwnSchema('t71', [
  'app_user',
  'staff_profile',
  'customer_profile',
  'session',
  'security_event',
  'audit_event',
  'garage_config', // CFG-01: the garage time zone
]);
const { pool } = await import('../../../shared/db.js');
const { createApp } = await import('../../../app.js');

const STAFF = new URL(process.env.STAFF_BASE_URL).host;
const APP = new URL(process.env.APP_BASE_URL).host;
const LOGS = '/logs';

const techAdmin = { id: randomUUID(), role: 'TECH_ADMIN' };
const technician = { id: randomUUID(), role: 'TECHNICIAN' };
const garageAdmin = { id: randomUUID(), role: 'GARAGE_ADMIN' };
const superAdmin = { id: randomUUID(), role: 'SUPER_ADMIN' };
const emailOf = ({ id }) => `${id}@test.invalid`;

const app = createApp({ sendMail: async () => {} });

before(async () => {
  const { rows } = await pool.query('SELECT current_database() AS name');
  assert.equal(rows[0].name, 'garage_test');
});

after(async () => {
  await pool.end();
  await own.drop();
});

beforeEach(async () => {
  await pool.query(
    'TRUNCATE app_user, staff_profile, customer_profile, session, security_event, audit_event, garage_config',
  );
  await pool.query(
    `INSERT INTO garage_config (time_zone, operating_days, opening_time, closing_time,
       horizon_days, deposit_percent, self_cancel_minutes, max_active_bookings,
       max_checkout_holds, no_show_grace_minutes)
     VALUES ('Europe/London', 'MON-FRI', '09:00', '17:00', 60, 10, 120, 2, 1, 30)`,
  );
  for (const user of [techAdmin, technician, garageAdmin, superAdmin]) {
    // An unusable placeholder hash: these tests never sign in with a password
    await pool.query(
      `INSERT INTO app_user (id, email, password_hash, role, status, email_verified_at)
       VALUES ($1, $2, 'not-a-real-hash', $3, 'ACTIVE', now())`,
      [user.id, emailOf(user), user.role],
    );
    await pool.query('INSERT INTO staff_profile (user_id, full_name) VALUES ($1, $2)', [
      user.id,
      `Test ${user.role}`,
    ]);
  }
});

async function securityEvent({
  at,
  type = 'LOGIN_FAILED',
  userId = null,
  identifierHash = null,
  portal = 'STAFF',
  userAgent = 'test-browser',
}) {
  await pool.query(
    `INSERT INTO security_event
       (occurred_at, event_type, user_id, attempted_identifier_hash, portal, ip_address, user_agent)
     VALUES ($1, $2, $3, $4, $5, '192.0.2.10', $6)`,
    [at, type, userId, identifierHash, portal, userAgent],
  );
}

async function auditEvent({
  at,
  action = 'STAFF_DISABLED',
  actor = techAdmin,
  entityId = technician.id,
  reason = null,
  details = null,
  fromState = null,
  toState = null,
}) {
  await pool.query(
    `INSERT INTO audit_event (occurred_at, actor_type, actor_user_id, actor_role_snapshot, action,
       entity_type, entity_id, from_state, to_state, reason, details)
     VALUES ($1, $2, $3, $4, $5, 'USER', $6, $7, $8, $9, $10)`,
    [
      at,
      actor ? 'USER' : 'SYSTEM',
      actor?.id ?? null,
      actor?.role ?? null,
      action,
      entityId,
      fromState,
      toState,
      reason,
      details,
    ],
  );
}

const csrfFrom = (html) => html.match(/name="_csrf"\s+value="([^"]+)"/)?.[1];

/** A signed-in staff agent, with its CSRF token for the write-route checks. */
async function signedIn(user = techAdmin) {
  const agent = await signInAs(request.agent(app), user);
  const page = await agent.get('/change-password').set('Host', STAFF).expect(200);
  return { agent, csrf: csrfFrom(page.text), get: (path) => agent.get(path).set('Host', STAFF) };
}

const rowCount = (html) => (html.match(/<tr><td>/g) ?? []).length;

/** Asserts the markers appear in this order on the page. */
function assertInOrder(html, markers) {
  const positions = markers.map((marker) => html.indexOf(marker));
  for (const [i, position] of positions.entries()) {
    assert.ok(position >= 0, `${markers[i]} should be shown`);
  }
  assert.deepEqual(
    [...positions].sort((a, b) => a - b),
    positions,
    `${markers.join(', ')} in that order`,
  );
}

test('US-STF-05 AC1: security events are listed newest first', async () => {
  await securityEvent({ at: '2026-12-01T10:00:00Z', userAgent: 'browser-oldest' });
  await securityEvent({ at: '2026-12-03T10:00:00Z', userAgent: 'browser-newest' });
  await securityEvent({ at: '2026-12-02T10:00:00Z', userAgent: 'browser-middle' });
  const client = await signedIn();
  const { text } = await client.get(LOGS).expect(200);
  assertInOrder(text, ['browser-newest', 'browser-middle', 'browser-oldest']);
});

test('US-STF-05 AC1: security events filter by event type', async () => {
  await securityEvent({ at: '2026-12-01T10:00:00Z', type: 'LOGIN_FAILED', userAgent: 'ua-fail' });
  await securityEvent({ at: '2026-12-01T11:00:00Z', type: 'LOCKOUT', userAgent: 'ua-lockout' });
  const client = await signedIn();
  const { text } = await client.get(`${LOGS}?type=LOCKOUT`).expect(200);
  assert.match(text, /ua-lockout/);
  assert.doesNotMatch(text, /ua-fail/);
  assert.equal(rowCount(text), 1);
});

test('US-STF-05 AC1: security events filter by the account email, in any case', async () => {
  await securityEvent({ at: '2026-12-01T10:00:00Z', userId: technician.id, userAgent: 'ua-tech' });
  await securityEvent({ at: '2026-12-01T11:00:00Z', userId: garageAdmin.id, userAgent: 'ua-ga' });
  const client = await signedIn();
  const typed = encodeURIComponent(` ${emailOf(technician).toUpperCase()} `);
  const { text } = await client.get(`${LOGS}?user=${typed}`).expect(200);
  assert.match(text, /ua-tech/);
  assert.match(text, new RegExp(emailOf(technician)));
  assert.doesNotMatch(text, /ua-ga/);

  const none = await client.get(`${LOGS}?user=nobody%40test.invalid`).expect(200);
  assert.match(none.text, /No results\. No account has the email nobody@test\.invalid\./);
  assert.equal(rowCount(none.text), 0, 'the filter is never dropped');
});

test('US-STF-05 AC1, CFG-01: dates are garage days in London time, both days included', async () => {
  // 23:30 UTC on 30 June is 00:30 on 1 July in London (BST)
  await securityEvent({ at: '2026-06-30T23:30:00Z', userAgent: 'ua-summer' });
  const client = await signedIn();

  const oneDay = await client.get(`${LOGS}?fromDay=2026-07-01&toDay=2026-07-01`).expect(200);
  assert.match(oneDay.text, /ua-summer/);
  assert.match(oneDay.text, /2026-07-01 00:30:00/);
  assert.match(oneDay.text, /Europe\/London/);

  const before = await client.get(`${LOGS}?toDay=2026-06-30`).expect(200);
  assert.doesNotMatch(before.text, /ua-summer/);
  const after = await client.get(`${LOGS}?fromDay=2026-07-02`).expect(200);
  assert.doesNotMatch(after.text, /ua-summer/);
});

test('US-STF-05 AC1: audit events filter by action, the actor and date, newest first', async () => {
  await auditEvent({ at: '2026-12-01T10:00:00Z', reason: 'reason-older' });
  await auditEvent({ at: '2026-12-02T10:00:00Z', reason: 'reason-newer' });
  await auditEvent({
    at: '2026-12-02T11:00:00Z',
    action: 'STAFF_ENABLED',
    reason: 'reason-enable',
  });
  await auditEvent({ at: '2026-12-02T12:00:00Z', actor: garageAdmin, reason: 'reason-ga' });
  await auditEvent({ at: '2026-11-01T10:00:00Z', reason: 'reason-november' });
  const client = await signedIn();

  const all = await client.get(`${LOGS}?tab=audit`).expect(200);
  assertInOrder(all.text, ['reason-ga', 'reason-enable', 'reason-newer', 'reason-older']);

  const user = encodeURIComponent(emailOf(techAdmin));
  const { text } = await client
    .get(`${LOGS}?tab=audit&type=STAFF_DISABLED&user=${user}&fromDay=2026-12-01&toDay=2026-12-31`)
    .expect(200);
  assertInOrder(text, ['reason-newer', 'reason-older']);
  assert.doesNotMatch(text, /reason-enable|reason-ga|reason-november/);
  assert.match(text, /TECH_ADMIN/);
});

test('US-STF-05 AC1, EC-50: the audit user filter matches what they did and what was done to them', async () => {
  await auditEvent({ at: '2026-12-01T10:00:00Z', actor: technician, reason: 'reason-did' });
  await auditEvent({
    at: '2026-12-01T11:00:00Z',
    actor: techAdmin,
    entityId: technician.id,
    reason: 'reason-done-to',
  });
  await auditEvent({
    at: '2026-12-01T12:00:00Z',
    actor: techAdmin,
    entityId: garageAdmin.id,
    reason: 'reason-other',
  });
  const client = await signedIn();
  const user = encodeURIComponent(emailOf(technician));
  const { text } = await client.get(`${LOGS}?tab=audit&user=${user}`).expect(200);
  assertInOrder(text, ['reason-done-to', 'reason-did']);
  assert.doesNotMatch(text, /reason-other/);
});

test('US-STF-05 AC1: an audit entry shows its change and details, and the scheduler as System', async () => {
  await auditEvent({
    at: '2026-12-01T10:00:00Z',
    actor: null,
    action: 'BOOKING_EXPIRED',
    fromState: 'PENDING_PAYMENT',
    toState: 'EXPIRED',
    details: { holdMinutes: 15 },
  });
  const client = await signedIn();
  const { text } = await client.get(`${LOGS}?tab=audit`).expect(200);
  assert.match(text, /<td>System<\/td>/);
  assert.match(text, /PENDING_PAYMENT → EXPIRED/);
  assert.match(text, /holdMinutes/);
});

test('US-STF-05 AC1, EC-50: 50 entries to a page, with Older and Newer links', async () => {
  await pool.query(
    `INSERT INTO security_event (occurred_at, event_type, portal, user_agent)
     SELECT timestamptz '2026-12-01 10:00Z' + make_interval(mins => n), 'LOGIN_FAILED', 'STAFF',
            'ua-' || n
     FROM generate_series(1, 51) AS n`,
  );
  const client = await signedIn();

  const first = await client.get(`${LOGS}?type=LOGIN_FAILED`).expect(200);
  assert.equal(rowCount(first.text), 50);
  assert.match(first.text, /ua-51/);
  assert.doesNotMatch(first.text, /ua-1</);
  assert.match(first.text, /href="\/logs\?tab=security&amp;type=LOGIN_FAILED&amp;page=2">Older/);
  assert.doesNotMatch(first.text, />Newer</);

  const second = await client.get(`${LOGS}?type=LOGIN_FAILED&page=2`).expect(200);
  assert.equal(rowCount(second.text), 1);
  assert.match(second.text, /ua-1</);
  assert.match(second.text, /href="\/logs\?tab=security&amp;type=LOGIN_FAILED">Newer/);
  assert.doesNotMatch(second.text, />Older</);
});

test('US-STF-05 AC2 [Sec]: neither tab has an edit or delete control', async () => {
  await securityEvent({ at: '2026-12-01T10:00:00Z' });
  await auditEvent({ at: '2026-12-01T10:00:00Z' });
  const client = await signedIn();
  for (const path of [LOGS, `${LOGS}?tab=audit`]) {
    const { text } = await client.get(path).expect(200);
    assert.equal(rowCount(text), 1);
    // The only POST form on the page is the layout's Sign out (US-AUTH-05)
    const postForms = text.match(/<form[^>]*method="post"[^>]*>/g) ?? [];
    assert.deepEqual(postForms, ['<form method="post" action="/logout">']);
    // The only buttons are the filter Search and Sign out
    const buttons = [...text.matchAll(/<button[^>]*>([^<]*)<\/button>/g)].map((m) => m[1].trim());
    assert.deepEqual(buttons.sort(), ['Search', 'Sign out']);
  }
});

test('US-STF-05 AC2 [Sec]: no write route exists, even with a valid CSRF token', async () => {
  await securityEvent({ at: '2026-12-01T10:00:00Z' });
  const client = await signedIn();
  for (const path of [LOGS, `${LOGS}/${randomUUID()}`, `${LOGS}/${randomUUID()}/delete`]) {
    for (const method of ['post', 'put', 'patch', 'delete']) {
      await client.agent[method](path)
        .set('Host', STAFF)
        .type('form')
        .send({ _csrf: client.csrf })
        .expect(404);
    }
  }
  const { rows } = await pool.query('SELECT count(*)::int AS n FROM security_event');
  assert.ok(rows[0].n >= 1, 'the entry is still there');
});

test('NFR-SEC-01 [Sec]: only the tech admin reads the logs (403 for other staff, logged)', async () => {
  // ERD §7: the super admin reads logs only during break-glass use, not built yet (US-SA)
  for (const user of [garageAdmin, technician, superAdmin]) {
    const client = await signedIn(user);
    await client.get(LOGS).expect(403);
    await client.get(`${LOGS}?tab=audit`).expect(403);
    const { rows } = await pool.query(
      "SELECT count(*)::int AS n FROM security_event WHERE event_type = 'ACCESS_DENIED' AND user_id = $1",
      [user.id],
    );
    assert.ok(rows[0].n >= 2, `${user.role} refusals are logged`);
  }
});

test('NFR-SEC-01 [Sec]: the logs need a staff sign-in and are not on the customer portal', async () => {
  await request(app).get(LOGS).set('Host', STAFF).expect(403);
  await request(app).get(LOGS).set('Host', APP).expect(404);
});

test('ERD §7 [Sec]: entries are escaped, and the typed-identifier hash is never shown', async () => {
  const HASHED_IDENTIFIER = 'hash-of-what-was-typed-0123456789abcdef';
  await securityEvent({
    at: '2026-12-01T10:00:00Z',
    identifierHash: HASHED_IDENTIFIER,
    userAgent: '<script>alert("ua")</script>',
  });
  await auditEvent({
    at: '2026-12-01T10:00:00Z',
    reason: '<img src=x onerror=alert(1)>',
    details: { note: '<b>bold</b>' },
  });
  const client = await signedIn();

  const security = await client.get(LOGS).expect(200);
  assert.doesNotMatch(security.text, /<script>alert/);
  assert.match(security.text, /&lt;script&gt;alert/);
  assert.doesNotMatch(security.text, new RegExp(HASHED_IDENTIFIER));
  assert.match(security.text, /Unknown account/);

  const audit = await client.get(`${LOGS}?tab=audit`).expect(200);
  assert.doesNotMatch(audit.text, /<img src=x|<b>bold/);
  assert.match(audit.text, /&lt;img src=x/);
});

test('W-41: invalid filters are a 400 with a field error and no results', async () => {
  await securityEvent({ at: '2026-12-01T10:00:00Z' });
  const client = await signedIn();
  const cases = [
    ['fromDay=2026-13-01', 'Enter a valid date'],
    ['type=DROP%20TABLE', 'Choose a security event type'],
    ['tab=audit&type=LOGIN_FAILED', 'Choose an audit action'],
    ['user=not-an-email', 'Enter a valid email address'],
    ['fromDay=2026-12-10&toDay=2026-12-01', 'End date must not be before start date.'],
    ['page=0', 'Choose a page'],
    ['tab=other', 'Choose Security events or Audit events'],
    ['sort=occurred_at', 'Use only the log filters'],
  ];
  for (const [query, message] of cases) {
    const { text } = await client.get(`${LOGS}?${query}`).expect(400);
    assert.match(text, new RegExp(message), query);
    assert.equal(rowCount(text), 0, `${query} shows no results`);
  }
});
