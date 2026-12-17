import assert from 'node:assert/strict';
import express from 'express';
import session from 'express-session';
import { after, before, describe, test } from 'node:test';
import request from 'supertest';
import { AUTH_FIXTURES } from '../src/shared/auth-fixtures.js';

const originalNodeEnv = process.env.NODE_ENV;
const originalDevSignInEnabled = process.env.DEV_SIGN_IN_ENABLED;
if (!process.env.APP_BASE_URL) process.env.APP_BASE_URL = 'http://app.localhost:3000';
if (!process.env.STAFF_BASE_URL) process.env.STAFF_BASE_URL = 'http://staff.localhost:3000';
if (!process.env.DATABASE_URL && process.env.TEST_DATABASE_URL)
  process.env.DATABASE_URL = process.env.TEST_DATABASE_URL;
if (!process.env.DATABASE_URL) process.env.DATABASE_URL = 'postgres://localhost:5432/garage_test';
if (!process.env.SESSION_SECRET) process.env.SESSION_SECRET = 'test-only-session-value';
process.env.NODE_ENV = 'development';
process.env.DEV_SIGN_IN_ENABLED = 'true';

const { createApp } = await import('../src/app.js');
const { closePool, query } = await import('../src/shared/db.js');
const { hashSessionId } = await import('../src/shared/session-store.js');
const { attachUser, requireCustomer, requireRole, requireStaff } =
  await import('../src/shared/auth.js');

const APP_HOST = new URL(process.env.APP_BASE_URL).host;
const STAFF_HOST = new URL(process.env.STAFF_BASE_URL).host;
const FIXTURE_USERS = Object.values(AUTH_FIXTURES);
const insertedFixtureIds = [];
const testSessionHashes = new Set();

function rememberSessionCookie(response) {
  for (const cookie of response.headers['set-cookie'] ?? []) {
    const encodedValue = cookie.split(';', 1)[0].split('=', 2)[1];
    const signedValue = encodedValue ? decodeURIComponent(encodedValue) : '';
    if (!signedValue.startsWith('s:')) continue;
    const sessionId = signedValue.slice(2).split('.', 1)[0];
    testSessionHashes.add(hashSessionId(sessionId, process.env.SESSION_SECRET));
  }
  return response;
}

function tracked(promise) {
  return promise.then(rememberSessionCookie);
}

async function ensureFixtureUsers() {
  for (const fixture of FIXTURE_USERS) {
    const result = await query(
      `INSERT INTO app_user (id, email, role, status, email_verified_at)
       VALUES ($1, $2, $3, 'ACTIVE', now())
       ON CONFLICT (id) DO NOTHING`,
      [fixture.id, `t261-auth-${fixture.role.toLowerCase()}@test.invalid`, fixture.role],
    );
    if (result.rowCount === 1) insertedFixtureIds.push(fixture.id);
  }
}

async function cleanFixtureData() {
  if (testSessionHashes.size > 0) {
    await query(`DELETE FROM session WHERE token_hash = ANY($1::text[])`, [[...testSessionHashes]]);
  }
  if (insertedFixtureIds.length > 0) {
    await query(`DELETE FROM session WHERE user_id = ANY($1::uuid[])`, [insertedFixtureIds]);
    await query(`DELETE FROM app_user WHERE id = ANY($1::uuid[])`, [insertedFixtureIds]);
  }
}

function createGuardApp() {
  const app = express();
  const identities = {
    CUSTOMER: { id: 'customer-test-id', role: 'CUSTOMER' },
    TECHNICIAN: { id: 'technician-test-id', role: 'TECHNICIAN' },
    GARAGE_ADMIN: { id: 'garage-admin-test-id', role: 'GARAGE_ADMIN' },
    TECH_ADMIN: { id: 'tech-admin-test-id', role: 'TECH_ADMIN' },
    SUPPORT: { id: 'support-test-id', role: 'SUPPORT' },
  };

  app.use(express.urlencoded({ extended: false }));
  app.use(
    session({
      secret: 'test-only-guard-session-value',
      resave: false,
      saveUninitialized: false,
    }),
  );
  app.post('/test-login', (req, res) => {
    const identity = identities[req.body?.role];
    if (!identity) return res.sendStatus(400);
    req.session.user = { ...identity };
    req.session.portal = identity.role === 'CUSTOMER' ? 'APP' : 'STAFF';
    return res.sendStatus(204);
  });
  app.post('/rotate-login', (req, res, next) => {
    req.session.regenerate((err) => {
      if (err) return next(err);
      req.session.user = { id: 'customer-test-id', role: 'CUSTOMER' };
      req.session.portal = 'APP';
      return req.session.save((saveErr) => (saveErr ? next(saveErr) : res.sendStatus(204)));
    });
  });
  app.use((req, res, next) => {
    if (req.path === '/customer' || req.path === '/tech-admin') req.portal = 'APP';
    if (req.path === '/staff') req.portal = 'STAFF';
    if (req.path === '/identity') req.portal = 'APP';
    return next();
  });
  app.use(attachUser);
  app.get('/customer', requireCustomer, (req, res) => res.json(req.user));
  app.get('/staff', requireStaff, (req, res) => res.json(req.user));
  app.get('/tech-admin', requireRole('TECH_ADMIN'), (req, res) => res.json(req.user));
  app.get('/identity', (req, res) => res.json(req.user ?? null));
  app.use((err, req, res, _next) => res.status(err.status ?? 500).send('error'));
  return app;
}

function csrfToken(html) {
  return html.match(/name="_csrf" value="([^"]+)"/)?.[1];
}

describe('shared authentication guards', () => {
  let guardApp;

  before(() => {
    guardApp = createGuardApp();
  });

  test('unauthenticated requests are refused by customer and staff guards', async () => {
    await request(guardApp).get('/customer').expect(403);
    await request(guardApp).get('/staff').expect(403);
  });

  test('authorized users reach the portal guard for their role', async () => {
    const customer = request.agent(guardApp);
    await customer.post('/test-login').type('form').send({ role: 'CUSTOMER' }).expect(204);
    await customer.get('/customer').expect(200, { id: 'customer-test-id', role: 'CUSTOMER' });

    const technician = request.agent(guardApp);
    await technician.post('/test-login').type('form').send({ role: 'TECHNICIAN' }).expect(204);
    await technician.get('/staff').expect(200, { id: 'technician-test-id', role: 'TECHNICIAN' });
  });

  test('incorrect roles and cross-portal access are refused', async () => {
    const customer = request.agent(guardApp);
    await customer.post('/test-login').type('form').send({ role: 'CUSTOMER' }).expect(204);
    await customer.get('/staff').expect(403);
    await customer.get('/tech-admin').expect(403);

    const technician = request.agent(guardApp);
    await technician.post('/test-login').type('form').send({ role: 'TECHNICIAN' }).expect(204);
    await technician.get('/customer').expect(403);
  });

  test('req.user exposes only the session identity and ignores request privilege fields', async () => {
    const customer = request.agent(guardApp);
    await customer
      .post('/test-login')
      .type('form')
      .send({ role: 'CUSTOMER', id: 'attacker-id', privilege: 'SUPER_ADMIN' })
      .expect(204);
    await customer.get('/identity').expect(200, { id: 'customer-test-id', role: 'CUSTOMER' });
  });

  test('old session ID cannot access a protected resource after rotation', async () => {
    const agent = request.agent(guardApp);
    const initial = await agent
      .post('/test-login')
      .type('form')
      .send({ role: 'CUSTOMER' })
      .expect(204);
    const oldCookie = initial.headers['set-cookie']?.[0]?.split(';')[0];
    assert.ok(oldCookie);

    await agent.post('/rotate-login').expect(204);
    await request(guardApp).get('/customer').set('Cookie', oldCookie).expect(403);
    await agent.get('/customer').expect(200, { id: 'customer-test-id', role: 'CUSTOMER' });
  });
});

describe('temporary development sign-in', () => {
  let app;

  before(async () => {
    await ensureFixtureUsers();
    app = createApp();
  });

  after(async () => {
    await cleanFixtureData();
    await closePool();
    process.env.NODE_ENV = originalNodeEnv;
    process.env.DEV_SIGN_IN_ENABLED = originalDevSignInEnabled;
  });

  test('offers only customer identity on the customer portal', async () => {
    const response = await tracked(
      request(app).get('/__dev/sign-in').set('Host', APP_HOST).expect(200),
    );
    assert.match(response.text, /value="CUSTOMER"/);
    assert.doesNotMatch(response.text, /TECHNICIAN|GARAGE_ADMIN|TECH_ADMIN|SUPER_ADMIN/);
  });

  test('offers only staff identities on the staff portal', async () => {
    const response = await tracked(
      request(app).get('/__dev/sign-in').set('Host', STAFF_HOST).expect(200),
    );
    assert.doesNotMatch(response.text, /value="CUSTOMER"/);
    assert.match(response.text, /value="TECHNICIAN"/);
  });

  test('requires CSRF and rejects a role that belongs to the other portal', async () => {
    const agent = request.agent(app);
    const form = await tracked(agent.get('/__dev/sign-in').set('Host', APP_HOST).expect(200));
    await tracked(
      agent
        .post('/__dev/sign-in')
        .set('Host', APP_HOST)
        .type('form')
        .send({ role: 'CUSTOMER' })
        .expect(403),
    );

    await tracked(
      agent
        .post('/__dev/sign-in')
        .set('Host', APP_HOST)
        .type('form')
        .send({ _csrf: csrfToken(form.text), role: 'TECH_ADMIN' })
        .expect(400),
    );
  });

  test('starts a fixed fictional identity and rotates the session on sign-in', async () => {
    const agent = request.agent(app);
    const form = await tracked(agent.get('/__dev/sign-in').set('Host', APP_HOST).expect(200));
    const preSignInCookie = form.headers['set-cookie']?.[0];
    const response = await tracked(
      agent
        .post('/__dev/sign-in')
        .set('Host', APP_HOST)
        .type('form')
        .send({
          _csrf: csrfToken(form.text),
          role: 'CUSTOMER',
          id: 'attacker-id',
        })
        .expect(302),
    );

    assert.equal(response.headers.location, '/');
    assert.notEqual(response.headers['set-cookie']?.[0], preSignInCookie);
    const home = await tracked(agent.get('/__dev/sign-in').set('Host', APP_HOST).expect(200));
    assert.match(home.text, /value="CUSTOMER"/);
  });

  test('disables the stub when development is not explicitly enabled', async () => {
    process.env.NODE_ENV = 'production';
    await tracked(request(app).get('/__dev/sign-in').set('Host', APP_HOST).expect(404));

    process.env.NODE_ENV = 'development';
    process.env.DEV_SIGN_IN_ENABLED = 'false';
    await tracked(request(app).get('/__dev/sign-in').set('Host', APP_HOST).expect(404));

    process.env.DEV_SIGN_IN_ENABLED = originalDevSignInEnabled;
    const { isDevelopmentSignInEnabled } = await import('../src/shared/auth.js');
    assert.equal(
      isDevelopmentSignInEnabled({
        hostname: new URL(process.env.APP_BASE_URL).hostname,
        socket: { remoteAddress: '192.0.2.1' },
      }),
      false,
    );
    assert.equal(
      isDevelopmentSignInEnabled({
        hostname: new URL(process.env.APP_BASE_URL).hostname,
        socket: {},
      }),
      false,
    );
  });
});

describe('T-9 guard checks', () => {
  let guardApp;

  before(() => {
    guardApp = createGuardApp();
  });

  test('T-9 Done when: a staff user is refused on a requireCustomer route', async () => {
    for (const role of ['TECHNICIAN', 'GARAGE_ADMIN', 'TECH_ADMIN']) {
      const staff = request.agent(guardApp);
      await staff.post('/test-login').type('form').send({ role }).expect(204);
      await staff.get('/customer').expect(403);
    }
  });

  test('every staff role except SUPPORT reaches a requireStaff route', async () => {
    for (const role of ['TECHNICIAN', 'GARAGE_ADMIN', 'TECH_ADMIN']) {
      const staff = request.agent(guardApp);
      await staff.post('/test-login').type('form').send({ role }).expect(204);
      await staff.get('/staff').expect(200);
    }
  });

  test('SUPPORT is reserved and refused by the staff guard', async () => {
    const support = request.agent(guardApp);
    await support.post('/test-login').type('form').send({ role: 'SUPPORT' }).expect(204);
    await support.get('/staff').expect(403);
  });

  test('requireRole refuses a misspelt or missing role when routes are set up', () => {
    assert.throws(() => requireRole('CUSTOMR'), TypeError);
    assert.throws(() => requireRole(), TypeError);
  });
});
