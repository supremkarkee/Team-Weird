// T-72.4: W-42 Payments monitor (US-STF-06, AD-06, EC-51), through the real app on a schema of
// the test's own on garage_test. The gateway is a fake, given to createApp({ paymentDeps }).
// The copied tables have no foreign keys, so transactions need no real bookings.
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { after, before, beforeEach, test } from 'node:test';
import request from 'supertest';
import { signInAs } from '../../../../tests/helpers/sign-in-as.js';
import { createOwnSchema } from '../../bookings/tests/helpers/own-schema.js';

process.env.NODE_ENV = 'development'; // plain-HTTP cookies for supertest
// AC2 looks for the configured gateway address and key on the page, so make sure there are
// some. Made-up values, used only when the environment has none.
const MADE_UP_ADDRESS = 'http://w42-gateway.test.invalid:4010';
const MADE_UP_VALUE = 'w42-made-up-configuration-value';
process.env.GATEWAY_URL ||= MADE_UP_ADDRESS;
process.env.GATEWAY_SECRET ||= MADE_UP_VALUE;

const own = await createOwnSchema('t72', [
  'app_user',
  'staff_profile',
  'session',
  'security_event',
  'garage_config', // CFG-01: the garage time zone
  'payment_transaction',
  'invoice',
]);
const { pool } = await import('../../../shared/db.js');
const { createApp } = await import('../../../app.js');
const { config } = await import('../../../config/index.js');
const { GatewayError } = await import('../../payments/gateway-client.js');
const { olderPage } = await import('../payments-monitor-service.js');
const { MAX_PAGE } = await import('../payments-monitor-validation.js');

const STAFF = new URL(process.env.STAFF_BASE_URL).host;
const APP = new URL(process.env.APP_BASE_URL).host;
const HOME = '/payments-monitor';

const techAdmin = { id: randomUUID(), role: 'TECH_ADMIN' };
const garageAdmin = { id: randomUUID(), role: 'GARAGE_ADMIN' };
const technician = { id: randomUUID(), role: 'TECHNICIAN' };
const superAdmin = { id: randomUUID(), role: 'SUPER_ADMIN' };

// The fake gateway: only health() is used on W-42
let gatewayDown = false;
let healthChecks = 0;
const gateway = {
  async health() {
    healthChecks += 1;
    if (gatewayDown) throw new GatewayError('GATEWAY_NETWORK_ERROR');
    return { status: 'ok' };
  },
};
const app = createApp({ sendMail: async () => {}, paymentDeps: { gateway } });

before(async () => {
  const { rows } = await pool.query('SELECT current_database() AS name');
  assert.equal(rows[0].name, 'garage_test');
});

after(async () => {
  await pool.end();
  await own.drop();
});

beforeEach(async () => {
  gatewayDown = false;
  healthChecks = 0;
  await pool.query(
    'TRUNCATE app_user, staff_profile, session, security_event, garage_config, payment_transaction, invoice',
  );
  await pool.query(
    `INSERT INTO garage_config (time_zone, operating_days, opening_time, closing_time,
       horizon_days, deposit_percent, self_cancel_minutes, max_active_bookings,
       max_checkout_holds, no_show_grace_minutes)
     VALUES ('Europe/London', 'MON-FRI', '09:00', '17:00', 60, 10, 120, 2, 1, 30)`,
  );
  for (const user of [techAdmin, garageAdmin, technician, superAdmin]) {
    // An unusable placeholder hash: these tests never sign in with a password
    await pool.query(
      `INSERT INTO app_user (id, email, password_hash, role, status, email_verified_at)
       VALUES ($1, $2, 'not-a-real-hash', $3, 'ACTIVE', now())`,
      [user.id, `${user.id}@test.invalid`, user.role],
    );
    await pool.query('INSERT INTO staff_profile (user_id, full_name) VALUES ($1, $2)', [
      user.id,
      `Test ${user.role}`,
    ]);
  }
});

/** A gateway transaction (deposit or balance), with its own booking ID. */
async function transaction({
  at,
  type = 'DEPOSIT',
  status = 'SUCCEEDED',
  amountPence = 1500,
  reference = null,
  errorCode = null,
}) {
  const bookingId = randomUUID();
  await pool.query(
    `INSERT INTO payment_transaction (booking_id, type, status, amount_pence, idempotency_key,
       gateway_tx_ref, last_error_code, created_at)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8)`,
    [bookingId, type, status, amountPence, `${bookingId}:${type}`, reference, errorCode, at],
  );
  return bookingId;
}

const csrfFrom = (html) => html.match(/name="_csrf"\s+value="([^"]+)"/)?.[1];

async function signedIn(user = techAdmin) {
  const agent = await signInAs(request.agent(app), user);
  const page = await agent.get('/change-password').set('Host', STAFF).expect(200);
  return { agent, csrf: csrfFrom(page.text), get: (path) => agent.get(path).set('Host', STAFF) };
}

const rowCount = (html) => (html.match(/<tr><td>/g) ?? []).length;

function assertInOrder(html, markers) {
  const positions = markers.map((marker) => html.indexOf(marker));
  for (const [i, position] of positions.entries()) {
    assert.ok(position >= 0, `${markers[i]} should be shown`);
  }
  assert.deepEqual(
    [...positions].sort((a, b) => a - b),
    positions,
    markers.join(', '),
  );
}

test('US-STF-06 AC1: transactions show their type, status, amount and gateway reference, newest first', async () => {
  await transaction({ at: '2026-12-01T10:00:00Z', amountPence: 1500, reference: 'ch_older' });
  await transaction({
    at: '2026-12-02T10:00:00Z',
    type: 'BALANCE',
    amountPence: 123456,
    reference: 'ch_newer',
  });
  const client = await signedIn();
  const { text } = await client.get(HOME).expect(200);
  assertInOrder(text, ['ch_newer', 'ch_older']);
  assert.match(
    text,
    /<td>02\/12\/2026, 10:00<\/td><td>Balance<\/td><td>Succeeded<\/td><td>£1,234\.56<\/td><td>ch_newer<\/td>/,
  );
  assert.match(text, /<td>Deposit<\/td><td>Succeeded<\/td><td>£15\.00<\/td><td>ch_older<\/td>/);
});

test('US-STF-06 AC1, EC-51: no gateway reference is a dash, and a failure shows its error code', async () => {
  await transaction({ at: '2026-12-01T10:00:00Z', status: 'PENDING' });
  await transaction({ at: '2026-12-01T11:00:00Z', status: 'FAILED', errorCode: 'card_declined' });
  const client = await signedIn();
  const { text } = await client.get(HOME).expect(200);
  assert.match(text, /<td>Pending<\/td><td>£15\.00<\/td><td>—<\/td><td>—<\/td>/);
  assert.match(text, /<td>Failed<\/td><td>£15\.00<\/td><td>—<\/td><td>card_declined<\/td>/);
});

test('US-STF-06 AC1, EC-51: times are in garage time, and the booking ID is not shown', async () => {
  // 09:00 UTC on 1 July is 10:00 in London (BST)
  const bookingId = await transaction({ at: '2026-07-01T09:00:00Z', reference: 'ch_summer' });
  const client = await signedIn();
  const { text } = await client.get(HOME).expect(200);
  assert.match(text, /<td>01\/07\/2026, 10:00<\/td>/);
  assert.doesNotMatch(text, new RegExp(bookingId), 'only the W-42 fields reach the page');
});

test('US-STF-06 AC1: the gateway is reachable, checked on this page load, in garage time', async () => {
  const client = await signedIn();
  const { text } = await client.get(HOME).expect(200);
  assert.match(text, /Gateway reachable\. Checked at \d{2}:\d{2}:\d{2} \(Europe\/London\)\./);
  assert.doesNotMatch(text, /Gateway unreachable/);
  assert.equal(healthChecks, 1);
});

test('US-STF-06 AC1, W-42: the gateway unreachable state shows, with the transactions still listed', async () => {
  await transaction({ at: '2026-12-01T10:00:00Z', reference: 'ch_still_shown' });
  gatewayDown = true;
  const client = await signedIn();
  const { text } = await client.get(HOME).expect(200);
  assert.match(text, /role="alert">Gateway unreachable: payments may fail\. Checked at /);
  assert.doesNotMatch(text, /Gateway reachable/);
  assert.match(text, /ch_still_shown/);
});

test('US-STF-06 AC1, W-42: with no transactions the page says so', async () => {
  const client = await signedIn();
  const { text } = await client.get(HOME).expect(200);
  assert.match(text, /No transactions yet\./);
  assert.equal(rowCount(text), 0);
});

test('US-STF-06 AC1, EC-51: 50 transactions to a page, with Older and Newer links', async () => {
  await pool.query(
    `INSERT INTO payment_transaction (booking_id, type, status, amount_pence, idempotency_key,
       gateway_tx_ref, created_at)
     SELECT gen_random_uuid(), 'DEPOSIT', 'SUCCEEDED', 1500, 'key-' || n, 'ch_' || n || '_',
            timestamptz '2026-12-01 10:00Z' + make_interval(mins => n)
     FROM generate_series(1, 51) AS n`,
  );
  const client = await signedIn();

  const first = await client.get(HOME).expect(200);
  assert.equal(rowCount(first.text), 50);
  assert.match(first.text, /ch_51_/);
  assert.doesNotMatch(first.text, /ch_1_/);
  assert.match(first.text, /href="\/payments-monitor\?page=2">Older/);
  assert.doesNotMatch(first.text, />Newer</);

  const second = await client.get(`${HOME}?page=2`).expect(200);
  assert.equal(rowCount(second.text), 1);
  assert.match(second.text, /ch_1_/);
  assert.match(second.text, /href="\/payments-monitor">Newer/);
  assert.doesNotMatch(second.text, />Older</);
});

test('W-42, EC-51: the Older link never goes past the last accepted page', async () => {
  assert.equal(MAX_PAGE, 9999);
  assert.equal(olderPage(1, true), 2);
  assert.equal(olderPage(1, false), null);
  assert.equal(olderPage(MAX_PAGE - 1, true), MAX_PAGE);
  assert.equal(olderPage(MAX_PAGE, true), null, 'page 9999 has no Older link');

  const client = await signedIn();
  await client.get(`${HOME}?page=${MAX_PAGE}`).expect(200);
  const { text } = await client.get(`${HOME}?page=${MAX_PAGE + 1}`).expect(400);
  assert.match(text, /Choose a page/);
});

test('US-STF-06 AC2 [Sec]: the page never shows the gateway address or key', async () => {
  await transaction({ at: '2026-12-01T10:00:00Z', reference: 'ch_one' });
  assert.ok(config.gatewayUrl && config.gatewaySecret, 'the test needs configured values');
  const client = await signedIn();
  for (const down of [false, true]) {
    gatewayDown = down;
    const { text } = await client.get(HOME).expect(200);
    assert.ok(!text.includes(config.gatewayUrl), 'no gateway address');
    assert.ok(!text.includes(new URL(config.gatewayUrl).host), 'no gateway host');
    assert.ok(!text.includes(config.gatewaySecret), 'no gateway key');
    assert.doesNotMatch(text, /<input(?![^>]*name="_csrf")/, 'nothing to type into or edit');
  }
});

test('US-STF-06 AC3 [Sec]: there are no money actions on the page', async () => {
  await transaction({ at: '2026-12-01T10:00:00Z', status: 'FAILED', errorCode: 'card_declined' });
  const client = await signedIn();
  const { text } = await client.get(HOME).expect(200);
  // The only POST form is the layout's Sign out (US-AUTH-05), and it is the only button
  const postForms = text.match(/<form[^>]*method="post"[^>]*>/g) ?? [];
  assert.deepEqual(postForms, ['<form method="post" action="/logout">']);
  const buttons = [...text.matchAll(/<button[^>]*>([^<]*)<\/button>/g)].map((m) => m[1].trim());
  assert.deepEqual(buttons, ['Sign out']);
  assert.doesNotMatch(text, /Refund|Settle|Retry/);
});

test('US-STF-06 AC3 [Sec]: no route changes anything, even with a valid CSRF token', async () => {
  await transaction({ at: '2026-12-01T10:00:00Z', status: 'FAILED', errorCode: 'card_declined' });
  const client = await signedIn();
  const paths = [HOME, `${HOME}/${randomUUID()}`, `${HOME}/refund`, `${HOME}/settle`];
  for (const path of paths) {
    for (const method of ['post', 'put', 'patch', 'delete']) {
      await client.agent[method](path)
        .set('Host', STAFF)
        .type('form')
        .send({ _csrf: client.csrf })
        .expect(404);
    }
  }
  const { rows } = await pool.query(
    'SELECT status, count(*)::int AS n FROM payment_transaction GROUP BY status',
  );
  assert.deepEqual(rows, [{ status: 'FAILED', n: 1 }], 'nothing changed');
});

test('NFR-SEC-01 [Sec]: only the tech admin sees the monitor (403 for other staff, logged)', async () => {
  for (const user of [garageAdmin, technician, superAdmin]) {
    const client = await signedIn(user);
    await client.get(HOME).expect(403);
    const { rows } = await pool.query(
      "SELECT count(*)::int AS n FROM security_event WHERE event_type = 'ACCESS_DENIED' AND user_id = $1",
      [user.id],
    );
    assert.ok(rows[0].n >= 1, `${user.role} refusal is logged`);
  }
  assert.equal(healthChecks, 0, 'a refused request never reaches the gateway');
});

test('NFR-SEC-01 [Sec]: the monitor needs a staff sign-in and is not on the customer portal', async () => {
  await request(app).get(HOME).set('Host', STAFF).expect(403);
  await request(app).get(HOME).set('Host', APP).expect(404);
  assert.equal(healthChecks, 0);
});

test('W-42 [Sec]: values from the gateway are escaped', async () => {
  await transaction({
    at: '2026-12-01T10:00:00Z',
    status: 'FAILED',
    reference: '<script>alert("ref")</script>',
    errorCode: '<img src=x onerror=alert(1)>',
  });
  const client = await signedIn();
  const { text } = await client.get(HOME).expect(200);
  assert.doesNotMatch(text, /<script>alert|<img src=x/);
  assert.match(text, /&lt;script&gt;alert/);
  assert.match(text, /&lt;img src=x/);
});

test('W-42: a bad page number or an unknown key is a 400', async () => {
  const client = await signedIn();
  for (const [query, message] of [
    ['page=0', 'Choose a page'],
    ['page=abc', 'Choose a page'],
    ['sort=amount', 'Use only the page number'],
  ]) {
    const { text } = await client.get(`${HOME}?${query}`).expect(400);
    assert.match(text, new RegExp(message), query);
  }
  assert.equal(healthChecks, 0, 'a refused query does not check the gateway');
});
