// T-74.4: the app-wide security baseline (NFR-SEC-03, NFR-SEC-04, NFR-SEC-08 to NFR-SEC-10,
// MS-APP-03, MS-APP-04, MS-APP-06 to MS-APP-08, MS-APP-14, EC-53). Not the security testing
// exercise: it confirms the baseline controls are in place on every route, through the real
// app, on a schema of the test's own on garage_test.
//
// Express 5 cannot list its own routes reliably, so the routes are listed below.
// WHEN YOU ADD A ROUTE, ADD IT HERE: GET pages to the page lists, state changes to POSTS.
//
// Transport-specific checks are in local-tls.test.js (Secure cookies) and
// caddy-redirect.test.js (real HTTP-to-HTTPS redirects in CI).
import assert from 'node:assert/strict';
import { createHmac } from 'node:crypto';
import { after, before, test } from 'node:test';
import { hash, argon2id } from 'argon2';
import request from 'supertest';
import { signInAs } from './helpers/sign-in-as.js';
import { createOwnSchema } from '../src/modules/bookings/tests/helpers/own-schema.js';

process.env.NODE_ENV = 'development'; // plain-HTTP cookies for supertest
const own = await createOwnSchema(
  't74',
  [
    'app_user',
    'audit_event',
    'bay',
    'booking',
    'calendar_day',
    'customer_profile',
    'email_token',
    'garage_config',
    'invoice',
    'payment_transaction',
    'security_event',
    'service_record',
    'session',
    'staff_profile',
    'technician_unavailability',
    'vehicle',
  ],
  { sequences: ['invoice_number_seq', 'credit_note_number_seq'] },
);
const { pool } = await import('../src/shared/db.js');
const { createApp } = await import('../src/app.js');

const APP = new URL(process.env.APP_BASE_URL).host;
const STAFF = new URL(process.env.STAFF_BASE_URL).host;
const NO_SUCH_ID = '00000000-0000-4000-8000-0000000000ff';
const CHOSEN = 'a-long-unusual-passphrase-t74';
const SCRIPT = '<script>alert("t74")</script>';

const accounts = {
  customer: { id: '00000000-0000-4000-8000-000000000741', role: 'CUSTOMER' },
  garageAdmin: { id: '00000000-0000-4000-8000-000000000742', role: 'GARAGE_ADMIN' },
  techAdmin: { id: '00000000-0000-4000-8000-000000000743', role: 'TECH_ADMIN' },
  technician: { id: '00000000-0000-4000-8000-000000000744', role: 'TECHNICIAN' },
  superAdmin: { id: '00000000-0000-4000-8000-000000000745', role: 'SUPER_ADMIN' },
};
const emailOf = ({ id }) => `${id}@test.invalid`;

// GET pages, by who can open them. An unknown ID is fine: the check is the response.
const ID = NO_SUCH_ID;
const PAGES = {
  appPublic: [
    '/',
    '/login',
    '/signup',
    '/signup/check-email',
    '/verify-email',
    '/verify-email/done',
    '/forgot-password',
    '/forgot-password/sent',
    '/reset-password',
    '/reset-password/done',
    '/account-deleted',
    '/confirm-email',
    '/confirm-email/done',
    '/static/site.css',
    '/static/countdown.js',
    '/static/copy-code.js',
    '/static/goodwill.css',
    '/static/manual-settlement.css',
    '/no-such-page',
  ],
  customer: [
    '/dashboard',
    '/vehicles',
    '/vehicles/new',
    `/vehicles/${ID}/edit`,
    '/profile',
    '/profile/email',
    '/profile/email/sent',
    '/profile/delete',
    '/book',
    '/book/date',
    `/book/hold/${ID}`,
    `/book/hold/${ID}/return`,
    '/bookings',
    `/bookings/${ID}`,
    `/bookings/${ID}/cancel`,
    '/change-password',
    '/change-password/done',
  ],
  staffPublic: [
    '/',
    '/login',
    '/login/code',
    '/login/recovery-code',
    '/static/site.css',
    `/admin/book/hold/${ID}/continue?session=test-only&status=cancelled&ts=1&sig=${'a'.repeat(64)}`,
    '/activate',
    '/activate/done',
    '/reset-password',
    '/reset-password/done',
    '/no-such-page',
  ],
  garageAdmin: [
    '/',
    '/schedule',
    '/admin/bookings',
    '/admin/payments',
    '/admin/book',
    '/admin/book/date',
    `/admin/book/hold/${ID}`,
    `/admin/book/hold/${ID}/return`,
    `/admin/bookings/${ID}`,
    `/admin/bookings/${ID}/cancel`,
    `/admin/bookings/${ID}/goodwill-refund`,
    `/admin/bookings/${ID}/manual-settlement`,
    `/admin/bookings/${ID}/reassign`,
    '/settings',
    '/settings/unavailability',
    '/change-password',
    '/change-password/done',
  ],
  techAdmin: [
    '/staff-accounts',
    '/staff-accounts/new',
    '/logs',
    '/logs?tab=audit',
    '/payments-monitor',
  ],
  technician: ['/jobs', `/jobs/${ID}`],
  superAdmin: ['/restore-access'],
};

// Every state-changing route (NFR-SEC-08), with who would normally send it
const POSTS = {
  appPublic: [
    '/login',
    '/logout',
    '/signup',
    '/verify-email',
    '/verify-email/resend',
    '/forgot-password',
    '/reset-password',
    '/confirm-email',
  ],
  customer: [
    '/vehicles',
    `/vehicles/${ID}`,
    `/vehicles/${ID}/archive`,
    '/profile',
    '/profile/email',
    '/profile/delete',
    '/book/hold',
    `/book/hold/${ID}/pay`,
    `/book/hold/${ID}/cancel`,
    `/bookings/${ID}/cancel`,
    '/change-password',
  ],
  staffPublic: [
    '/login',
    '/logout',
    '/login/code',
    '/login/code/resend',
    '/login/recovery-code',
    '/activate',
    '/reset-password',
  ],
  garageAdmin: [
    '/settings',
    '/settings/unavailability',
    '/admin/book/hold',
    `/admin/book/hold/${ID}/pay`,
    `/admin/book/hold/${ID}/cancel`,
    `/admin/payments/${ID}/external-refund`,
    `/admin/bookings/${ID}/no-show`,
    `/admin/bookings/${ID}/cancel`,
    `/admin/bookings/${ID}/goodwill-refund`,
    `/admin/bookings/${ID}/manual-settlement`,
    `/admin/bookings/${ID}/reassign`,
    `/admin/bookings/${ID}/reschedule`,
    '/change-password',
  ],
  techAdmin: [
    '/staff-accounts',
    `/staff-accounts/${ID}/disable`,
    `/staff-accounts/${ID}/enable`,
    `/staff-accounts/${ID}/role`,
    `/staff-accounts/${ID}/password-reset`,
  ],
  technician: [`/jobs/${ID}/complete`],
  superAdmin: [
    `/restore-access/${accounts.garageAdmin.id}/disable`,
    `/restore-access/${accounts.garageAdmin.id}/enable`,
    `/restore-access/${accounts.garageAdmin.id}/password-reset`,
    '/logout',
  ],
};

const HOST_OF = {
  appPublic: APP,
  customer: APP,
  staffPublic: STAFF,
  garageAdmin: STAFF,
  techAdmin: STAFF,
  technician: STAFF,
  superAdmin: STAFF,
};

const sent = [];
const app = createApp({
  sendMail: async (email) => void sent.push(email),
  breakGlassEmail: 't74-break-glass@test.invalid',
  paymentDeps: {
    gateway: {
      async health() {
        return { status: 'ok' };
      },
    },
  },
});
const agents = {};

before(async () => {
  const { rows } = await pool.query('SELECT current_database() AS name');
  assert.equal(rows[0].name, 'garage_test');

  await pool.query(
    `INSERT INTO garage_config (time_zone, operating_days, opening_time, closing_time,
       horizon_days, deposit_percent, self_cancel_minutes, max_active_bookings,
       max_checkout_holds, no_show_grace_minutes)
     VALUES ('Europe/London', 'MON-FRI', '09:00', '17:00', 60, 10, 120, 2, 1, 30)`,
  );
  await pool.query('INSERT INTO bay (bay_number) VALUES (1)');

  const passwordHash = await hash(CHOSEN, { type: argon2id });
  for (const user of Object.values(accounts)) {
    await pool.query(
      `INSERT INTO app_user (id, email, password_hash, role, status, email_verified_at)
       VALUES ($1, $2, $3, $4, 'ACTIVE', now())`,
      [user.id, emailOf(user), passwordHash, user.role],
    );
    // NFR-SEC-03, MS-APP-08: every name tries to run script
    if (user.role === 'CUSTOMER') {
      await pool.query(
        `INSERT INTO customer_profile (user_id, full_name, phone_number)
         VALUES ($1, $2, '+447700900123')`,
        [user.id, `Customer ${SCRIPT}`],
      );
    } else {
      await pool.query('INSERT INTO staff_profile (user_id, full_name) VALUES ($1, $2)', [
        user.id,
        `Staff ${SCRIPT}`,
      ]);
    }
  }

  agents.appPublic = request.agent(app);
  agents.staffPublic = request.agent(app);
  for (const [name, user] of Object.entries(accounts)) {
    agents[name] = await signInAs(request.agent(app), user);
  }
});

after(async () => {
  await pool.end();
  await own.drop();
});

/** Every page in PAGES, fetched by the right agent on the right portal. */
async function everyPage() {
  const responses = [];
  for (const [who, paths] of Object.entries(PAGES)) {
    for (const path of paths) {
      const res = await agents[who].get(path).set('Host', HOST_OF[who]);
      responses.push({ who, path, res });
    }
  }
  // The half-signed-in routes redirect without a pending session; visit the actual forms too.
  const visitor = request.agent(app);
  const login = await visitor.get('/login').set('Host', STAFF).expect(200);
  const signedPassword = await visitor
    .post('/login')
    .set('Host', STAFF)
    .type('form')
    .send({
      _csrf: login.text.match(/name="_csrf"\s+value="([^"]+)"/)[1],
      email: emailOf(accounts.superAdmin),
      password: CHOSEN,
    })
    .expect(302)
    .expect('Location', '/login/code');
  assertSecurityHeaders(signedPassword, 'POST /login (staff password accepted)');
  const codePage = await visitor.get('/login/code').set('Host', STAFF).expect(200);
  const code = sent.at(-1)?.text.match(/sign-in code is (\d{6})/)?.[1];
  assert.ok(code, 'the fake mailbox received a sign-in code');
  const missingCodeToken = await visitor
    .post('/login/code')
    .set('Host', STAFF)
    .type('form')
    .send({ code })
    .expect(403);
  assertSecurityHeaders(missingCodeToken, 'POST /login/code without CSRF in pending session');
  const acceptedCode = await visitor
    .post('/login/code')
    .set('Host', STAFF)
    .type('form')
    .send({ _csrf: codePage.text.match(/name="_csrf"\s+value="([^"]+)"/)[1], code })
    .expect(302)
    .expect('Location', '/login/recovery-code');
  assertSecurityHeaders(acceptedCode, 'POST /login/code (code accepted)');
  const recoveryPage = await visitor.get('/login/recovery-code').set('Host', STAFF).expect(200);
  const missingRecoveryToken = await visitor
    .post('/login/recovery-code')
    .set('Host', STAFF)
    .type('form')
    .send({})
    .expect(403);
  assertSecurityHeaders(missingRecoveryToken, 'POST /login/recovery-code without CSRF in pending session');
  responses.push(
    { who: 'staffPending', path: '/login/code', res: codePage },
    { who: 'staffPending', path: '/login/recovery-code', res: recoveryPage },
  );
  return responses;
}

/**
 * A customer session of its own, for checks that send it to the staff portal: the app ends
 * a session used on the wrong portal, so the shared customer agent must not be used there.
 */
const disposableCustomer = () => signInAs(request.agent(app), accounts.customer);

let pagesCache;
const pages = async () => (pagesCache ??= await everyPage());
const isHtml = (res) => /text\/html/.test(res.headers['content-type'] ?? '');
const directive = (res, name) =>
  res.headers['content-security-policy']
    ?.split(';')
    .map((part) => part.trim())
    .find((part) => part.startsWith(`${name} `));

/** A CSRF token for this agent from a page that has a form. */
async function csrfFor(who) {
  const path = ['appPublic', 'staffPublic'].includes(who) ? '/login' : '/change-password';
  const page = await agents[who].get(path).set('Host', HOST_OF[who]);
  return page.text.match(/name="_csrf"\s+value="([^"]+)"/)?.[1];
}

/** The session cookie a response sets, as its parts. */
function sessionCookie(res) {
  const raw = (res.headers['set-cookie'] ?? []).find((c) => c.startsWith('sid='));
  if (!raw) return undefined;
  const [pair, ...attributes] = raw.split(';').map((part) => part.trim());
  return {
    value: decodeURIComponent(pair.slice('sid='.length)),
    attributes: attributes.map((a) => a.toLowerCase()),
  };
}

test('T-74.4: no listed page crashes, and the new screens and assets actually render', async () => {
  const mustRender = new Set([
    '/admin/book',
    '/admin/payments',
    '/payments-monitor',
    '/restore-access',
  ]);
  for (const { who, path, res } of await pages()) {
    assert.ok(res.status < 500, `${who} GET ${path} gave ${res.status}`);
    if (mustRender.has(path) || path.startsWith('/static/') || path.includes('/continue?')) {
      assert.equal(res.status, 200, `${who} GET ${path}`);
    }
    if (path === '/no-such-page') assert.equal(res.status, 404, `${who} GET ${path}`);
  }
});

/** Header contract applies to errors and POST responses as well as successful GETs. */
function assertSecurityHeaders(res, where) {
  assert.ok(res.headers['content-security-policy'], `CSP on ${where}`);
  assert.equal(res.headers['x-content-type-options'], 'nosniff', where);
  assert.ok(
    ['no-referrer', 'same-origin', 'strict-origin', 'strict-origin-when-cross-origin'].includes(
      res.headers['referrer-policy'],
    ),
    `Referrer-Policy on ${where}`,
  );
  assert.equal(res.headers['x-powered-by'], undefined, `no X-Powered-By on ${where}`);
  assert.equal(directive(res, 'frame-ancestors'), "frame-ancestors 'none'", where);
  assert.equal(res.headers['x-frame-options'], 'DENY', where);
  assert.equal(directive(res, 'script-src'), "script-src 'self'", where);
  assert.equal(directive(res, 'script-src-attr'), "script-src-attr 'none'", where);
  assert.equal(directive(res, 'object-src'), "object-src 'none'", where);
  assert.equal(directive(res, 'base-uri'), "base-uri 'self'", where);
  const maxAge = Number(res.headers['strict-transport-security']?.match(/max-age=(\d+)/)?.[1]);
  assert.ok(maxAge >= 15_552_000, `HSTS of at least 180 days on ${where}`);
}

test('NFR-SEC-03, NFR-SEC-09, NFR-SEC-10, MS-APP-14: security headers on GETs and errors', async () => {
  const extra = [
    await request(app).get('/').set('Host', 'unknown.example.test').expect(400),
    await (await disposableCustomer()).get('/admin/bookings').set('Host', STAFF).expect(403),
  ];
  for (const res of [...(await pages()).map((p) => p.res), ...extra]) {
    assertSecurityHeaders(res, `${res.req.path} (${res.status})`);
  }
});

test('NFR-SEC-03: no page has inline script, event-handler attributes or javascript: links', async () => {
  for (const { path, res } of await pages()) {
    if (!isHtml(res)) continue;
    const scripts = [...res.text.matchAll(/<script\b([^>]*)>/gi)].map((m) => m[1]);
    assert.ok(
      scripts.every((attributes) => /\ssrc="\/static\/[^"]+"/.test(attributes)),
      `only /static scripts on ${path}`,
    );
    assert.doesNotMatch(res.text, /<[a-z][^>]*\son[a-z]+\s*=/i, `no on…= handlers on ${path}`);
    assert.doesNotMatch(res.text, /javascript:/i, `no javascript: links on ${path}`);
  }
});

test('NFR-SEC-03, MS-APP-08: user text shows as text, on both portals', async () => {
  const escaped = /&lt;script&gt;alert\(&quot;t74&quot;\)&lt;\/script&gt;/;
  // The customer's own name (customer portal) and staff names (staff portal, W-39)
  const profile = await agents.customer.get('/profile').set('Host', APP).expect(200);
  const staffList = await agents.techAdmin.get('/staff-accounts').set('Host', STAFF).expect(200);
  const restoreAccess = await agents.superAdmin.get('/restore-access').set('Host', STAFF).expect(200);
  for (const res of [profile, staffList, restoreAccess]) {
    assert.match(res.text, escaped);
    assert.ok(!res.text.includes(SCRIPT), 'never the raw script');
  }
});

test('NFR-SEC-08: every form that changes something carries the CSRF token', async () => {
  for (const { path, res } of await pages()) {
    if (!isHtml(res)) continue;
    const forms = res.text.match(/<form\b[^>]*method="post"[^>]*>[\s\S]*?<\/form>/gi) ?? [];
    for (const form of forms) {
      // The token field, however the template lays the tag out (some span several lines)
      const token = (form.match(/<input\b[^>]*>/gi) ?? []).find((tag) =>
        /\sname="_csrf"/.test(tag),
      );
      assert.ok(token, `a _csrf field in the form on ${path}`);
      assert.match(token, /\stype="hidden"/, `hidden _csrf field on ${path}`);
      assert.match(token, /\svalue="[^"]+"/, `a _csrf value on ${path}`);
    }
  }
});

test('NFR-SEC-08, MS-APP-07: every state change without a CSRF token is refused (403)', async () => {
  for (const [who, paths] of Object.entries(POSTS)) {
    for (const path of paths) {
      const res = await agents[who].post(path).set('Host', HOST_OF[who]).type('form').send({});
      assert.equal(res.status, 403, `${who} POST ${path} without a token gave ${res.status}`);
      assertSecurityHeaders(res, `${who} POST ${path} (${res.status})`);
    }
  }
});

test("NFR-SEC-08, MS-APP-07: another session's token is refused, and the session's own is accepted", async () => {
  const theirs = await csrfFor('garageAdmin'); // another user's token
  assert.ok(theirs, 'the other session has a token');
  const forged = await agents.customer
    .post('/vehicles')
    .set('Host', APP)
    .type('form')
    .send({ _csrf: theirs, registration: 'AB12CDE' });
  assert.equal(forged.status, 403);
  assertSecurityHeaders(forged, 'POST /vehicles with a different session token');

  const own = await csrfFor('customer');
  assert.ok(own, 'the customer has a token');
  const real = await agents.customer.post('/vehicles').set('Host', APP).type('form').send({
    _csrf: own,
  });
  assert.equal(real.status, 400, 'with its own token the request reaches vehicle form validation');
  assertSecurityHeaders(real, 'POST /vehicles with valid CSRF and invalid form fields');
  const { rows } = await pool.query('SELECT count(*)::int AS n FROM vehicle');
  assert.equal(rows[0].n, 0, 'the forged request changed nothing');
});

test('NFR-SEC-04: the session cookie is HttpOnly, host-only and SameSite (Lax customers, Strict staff)', async () => {
  const customer = sessionCookie(await request(app).get('/login').set('Host', APP));
  const staff = sessionCookie(await request(app).get('/login').set('Host', STAFF));
  for (const [cookie, sameSite] of [
    [customer, 'samesite=lax'],
    [staff, 'samesite=strict'],
  ]) {
    assert.ok(cookie, 'a session cookie is set');
    assert.ok(cookie.attributes.includes('httponly'), 'HttpOnly (MS-APP-03)');
    assert.ok(cookie.attributes.includes(sameSite), sameSite);
    assert.ok(cookie.attributes.includes('path=/'));
    assert.ok(!cookie.attributes.some((a) => a.startsWith('domain=')), 'never the parent domain');
  }
});

test('NFR-SEC-04: independent sessions have distinct IDs stored only as hashes', async () => {
  const ids = [];
  for (let i = 0; i < 2; i += 1) {
    const cookie = sessionCookie(await request(app).get('/login').set('Host', APP).expect(200));
    const id = cookie?.value.match(/^s:([A-Za-z0-9_-]+)\./)?.[1];
    assert.ok(id && Buffer.from(id, 'base64url').length >= 16, 'at least 128 bits of ID data');
    ids.push(id);
  }
  assert.ok(ids[0] !== ids[1], 'separate sessions have distinct IDs');
  const { rows } = await pool.query('SELECT token_hash, data::text AS data FROM session');
  for (const id of ids) {
    const expectedHash = createHmac('sha256', process.env.SESSION_SECRET).update(id).digest('hex');
    assert.ok(rows.some((r) => r.token_hash === expectedHash), 'the matching hash is persisted');
    assert.ok(rows.every((r) => r.token_hash !== id && !r.data.includes(id)), 'never the raw ID');
  }
});

test('NFR-SEC-04, MS-APP-04: signing in replaces the session ID, and the old one no longer works', async () => {
  const visitor = request.agent(app);
  const page = await visitor.get('/login').set('Host', APP).expect(200);
  const before = sessionCookie(page).value;
  const signIn = await visitor
    .post('/login')
    .set('Host', APP)
    .type('form')
    .send({
      _csrf: page.text.match(/name="_csrf"\s+value="([^"]+)"/)[1],
      email: emailOf(accounts.customer),
      password: CHOSEN,
    });
  assert.ok([302, 303].includes(signIn.status), `signed in (${signIn.status})`);
  const signedInId = sessionCookie(signIn).value;
  assert.ok(signedInId !== before, 'a new session ID at sign-in');
  await visitor.get('/vehicles').set('Host', APP).expect(200);

  // The ID from before sign-in is not signed in (session fixation)
  const planted = await request(app)
    .get('/vehicles')
    .set('Host', APP)
    .set('Cookie', `sid=${encodeURIComponent(before)}`);
  assert.ok([302, 303].includes(planted.status), `sent to sign in (${planted.status})`);
  assert.match(planted.headers.location, /\/login/);
  assertSecurityHeaders(signIn, 'successful sign-in redirect');
});

test('NFR-SEC-04, MS-APP-06: a customer session cookie does not work on the staff portal', async () => {
  const copied = await disposableCustomer();
  const res = await copied.get('/').set('Host', STAFF);
  assert.equal(res.status, 403);
  assertSecurityHeaders(res, 'customer session copied to staff portal');
  assert.doesNotMatch(res.text, /Day schedule|Staff accounts/);
  // The app also ends that session, so the copied cookie stops working on its own portal too
  const back = await copied.get('/vehicles').set('Host', APP);
  assert.match(back.headers.location ?? '', /\/login/);
  assertSecurityHeaders(back, 'revoked session on customer portal');
});
