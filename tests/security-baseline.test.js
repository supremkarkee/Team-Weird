// T-74.4: the app-wide security baseline (NFR-SEC-03, NFR-SEC-04, NFR-SEC-08 to NFR-SEC-10,
// MS-APP-03, MS-APP-04, MS-APP-06 to MS-APP-08, MS-APP-14, EC-53). Not the security testing
// exercise: it confirms the baseline controls are in place on every route, through the real
// app, on a schema of the test's own on garage_test.
//
// Express 5 cannot list its own routes reliably, so the routes are listed below.
// WHEN YOU ADD A ROUTE, ADD IT HERE: GET pages to the page lists, state changes to POSTS.
//
// Waiting for T-97.4 (local HTTPS): the HTTP-to-HTTPS redirect (NFR-SEC-09) and the Secure
// cookie flag, which the session library sends only over HTTPS. They are test.todo below.
import assert from 'node:assert/strict';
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
    '/no-such-page',
  ],
  customer: [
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
    '/login',
    '/login/code',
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
    `/admin/bookings/${ID}`,
    `/admin/bookings/${ID}/cancel`,
    `/admin/bookings/${ID}/goodwill-refund`,
    `/admin/bookings/${ID}/manual-settlement`,
    `/admin/bookings/${ID}/reassign`,
    '/settings',
    '/settings/unavailability',
    '/change-password',
  ],
  techAdmin: ['/staff-accounts', '/staff-accounts/new', '/logs', '/logs?tab=audit'],
  technician: ['/jobs', `/jobs/${ID}`],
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
    '/activate',
    '/reset-password',
  ],
  garageAdmin: [
    '/settings',
    '/settings/unavailability',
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
};

const HOST_OF = {
  appPublic: APP,
  customer: APP,
  staffPublic: STAFF,
  garageAdmin: STAFF,
  techAdmin: STAFF,
  technician: STAFF,
};

const app = createApp({ sendMail: async () => {} });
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

test('T-74.4: no listed page crashes, so every check below sees a real response', async () => {
  for (const { who, path, res } of await pages()) {
    assert.ok(res.status < 500, `${who} GET ${path} gave ${res.status}`);
  }
});

test('NFR-SEC-10: every response has a Content-Security-Policy, nosniff and a strict Referrer-Policy', async () => {
  const extra = [
    await request(app).get('/').set('Host', 'unknown.example.test'), // refused host (400)
    await (await disposableCustomer()).get('/admin/bookings').set('Host', STAFF), // 403
  ];
  for (const res of [...(await pages()).map((p) => p.res), ...extra]) {
    const where = `${res.req.path} (${res.status})`;
    assert.ok(res.headers['content-security-policy'], `CSP on ${where}`);
    assert.equal(res.headers['x-content-type-options'], 'nosniff', where);
    assert.ok(
      ['no-referrer', 'same-origin', 'strict-origin', 'strict-origin-when-cross-origin'].includes(
        res.headers['referrer-policy'],
      ),
      `Referrer-Policy on ${where}`,
    );
    assert.equal(res.headers['x-powered-by'], undefined, `no X-Powered-By on ${where}`);
  }
});

test("NFR-SEC-10, MS-APP-14: no page can be framed (frame-ancestors 'none', X-Frame-Options DENY)", async () => {
  const checkout = await agents.customer.get(`/book/hold/${ID}`).set('Host', APP);
  for (const res of [...(await pages()).map((p) => p.res), checkout]) {
    const where = `${res.req.path} (${res.status})`;
    assert.equal(directive(res, 'frame-ancestors'), "frame-ancestors 'none'", where);
    assert.equal(res.headers['x-frame-options'], 'DENY', where);
  }
});

test('NFR-SEC-03: the CSP blocks inline script and plugins on every response', async () => {
  for (const { path, res } of await pages()) {
    const scriptSrc = directive(res, 'script-src') ?? directive(res, 'default-src');
    assert.ok(scriptSrc, `script-src on ${path}`);
    assert.doesNotMatch(scriptSrc, /'unsafe-inline'|'unsafe-eval'|\*/, path);
    assert.equal(directive(res, 'script-src-attr'), "script-src-attr 'none'", path);
    assert.equal(directive(res, 'object-src'), "object-src 'none'", path);
    assert.equal(directive(res, 'base-uri'), "base-uri 'self'", path);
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
  for (const res of [profile, staffList]) {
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
    }
  }
});

test("NFR-SEC-08, MS-APP-07: another session's token is refused, and the session's own is accepted", async () => {
  const theirs = await csrfFor('garageAdmin'); // another user's token
  const forged = await agents.customer
    .post('/vehicles')
    .set('Host', APP)
    .type('form')
    .send({ _csrf: theirs, registration: 'AB12CDE' });
  assert.equal(forged.status, 403);

  const own = await csrfFor('customer');
  const real = await agents.customer.post('/vehicles').set('Host', APP).type('form').send({
    _csrf: own,
  });
  assert.notEqual(real.status, 403, 'with its own token the request reaches the route');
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

test('NFR-SEC-04: session IDs are random (at least 128 bits) and stored only as a hash', async () => {
  const cookie = sessionCookie(await request(app).get('/login').set('Host', APP));
  const id = cookie.value.match(/^s:([^.]+)\./)?.[1];
  assert.ok(id && id.length >= 22, 'at least 128 bits of base64url');
  const { rows } = await pool.query('SELECT token_hash, data::text AS data FROM session');
  assert.ok(rows.length > 0);
  assert.ok(
    rows.every((r) => r.token_hash !== id && !r.data.includes(id)),
    'never the raw ID',
  );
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
  assert.notEqual(signedInId, before, 'a new session ID at sign-in');

  // The ID from before sign-in is not signed in (session fixation)
  const planted = await request(app)
    .get('/vehicles')
    .set('Host', APP)
    .set('Cookie', `sid=${encodeURIComponent(before)}`);
  assert.ok([302, 303].includes(planted.status), `sent to sign in (${planted.status})`);
  assert.match(planted.headers.location, /\/login/);
});

test('NFR-SEC-04, MS-APP-06: a customer session cookie does not work on the staff portal', async () => {
  const copied = await disposableCustomer();
  const res = await copied.get('/').set('Host', STAFF);
  assert.equal(res.status, 403);
  assert.doesNotMatch(res.text, /Day schedule|Staff accounts/);
  // The app also ends that session, so the copied cookie stops working on its own portal too
  const back = await copied.get('/vehicles').set('Host', APP);
  assert.match(back.headers.location ?? '', /\/login/);
});

test('NFR-SEC-09: HSTS is sent on every response', async () => {
  for (const { path, res } of await pages()) {
    const maxAge = Number(res.headers['strict-transport-security']?.match(/max-age=(\d+)/)?.[1]);
    assert.ok(maxAge >= 15_552_000, `HSTS of at least 180 days on ${path}`);
  }
});

test.todo('NFR-SEC-09: plain HTTP redirects to HTTPS (after T-97.4, local HTTPS)');
test.todo('NFR-SEC-04: the session cookie is Secure (after T-97.4: sent only over HTTPS)');
