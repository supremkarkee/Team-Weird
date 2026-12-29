// US-PUB-02 (application user stories) and MS-APP-11: being sent to sign in and coming back,
// through the real app and the garage_test database. The test customer has a fixed ID and
// is reset before each test, not deleted, because the security log keeps rows that point at it.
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
const { safeReturnPath } = await import('../return-path.js');

const APP = 'app.localhost';
const PASSWORD = 'a-long-unusual-passphrase';
const CUSTOMER = { id: '00000000-0000-4000-8000-000000000311', email: 't31-customer@test.invalid' };

let app;
let passwordHash;

function csrfFrom(html) {
  return html.match(/name="_csrf" value="([^"]+)"/)?.[1];
}

function nextFieldFrom(html) {
  return html.match(/name="next" value="([^"]*)"/)?.[1];
}

/** Open the sign-in page at `path` and sign in, sending `next` as the form gives it (or an override). */
async function signInFrom(agent, path, { next, password = PASSWORD } = {}) {
  const page = await agent.get(path).set('Host', APP).expect(200);
  const form = { _csrf: csrfFrom(page.text), email: CUSTOMER.email, password };
  const field = next ?? nextFieldFrom(page.text);
  if (field !== undefined) form.next = field;
  return agent.post('/login').set('Host', APP).type('form').send(form);
}

describe('US-PUB-02 be prompted to sign in, then return', () => {
  before(async () => {
    const { rows } = await query('SELECT current_database() AS name');
    assert.equal(rows[0].name, 'garage_test', 'Identity tests need the garage_test database');
    passwordHash = await hash(PASSWORD, { type: argon2id });
  });

  beforeEach(async () => {
    // A new app for each test, so the NFR-SEC-05 rate limits start at zero (T-37.2)
    app = createApp();
    await query(
      `INSERT INTO app_user (id, email, password_hash, role, status, email_verified_at)
       VALUES ($1, $2, $3, 'CUSTOMER', 'ACTIVE', now())
       ON CONFLICT (id) DO UPDATE
       SET email = EXCLUDED.email, password_hash = EXCLUDED.password_hash, role = 'CUSTOMER',
           status = 'ACTIVE', email_verified_at = now(), failed_login_count = 0,
           locked_until = NULL`,
      [CUSTOMER.id, CUSTOMER.email, passwordHash],
    );
    await query(
      `INSERT INTO customer_profile (user_id, full_name, phone_number)
       VALUES ($1, 'T31 Customer', '+447700900311') ON CONFLICT DO NOTHING`,
      [CUSTOMER.id],
    );
  });

  after(() => closePool());

  test('US-PUB-02 AC1: a signed-out visitor is sent to sign in, with a link to register', async () => {
    const res = await request(app).get('/vehicles/new').set('Host', APP).expect(302);
    assert.equal(res.headers.location, '/login?next=%2Fvehicles%2Fnew');

    const page = await request(app).get(res.headers.location).set('Host', APP).expect(200);
    assert.match(page.text, /<h1>Sign in<\/h1>/);
    assert.match(page.text, /<a href="\/signup">Create an account<\/a>/);
    assert.equal(nextFieldFrom(page.text), '/vehicles/new');
  });

  test('US-PUB-02 AC1: starting a booking while signed out also goes to sign in', async () => {
    const res = await request(app).get('/book').set('Host', APP).expect(302);
    assert.equal(res.headers.location, '/login?next=%2Fbook');
  });

  test('US-PUB-02 AC2: signing in from the booking prompt returns to booking', async () => {
    const agent = request.agent(app);
    const prompt = await agent.get('/book').set('Host', APP).expect(302);
    const res = await signInFrom(agent, prompt.headers.location);
    assert.equal(res.status, 302);
    assert.equal(res.headers.location, '/book');
  });

  test('US-PUB-02 AC1: a form posted while signed out goes to sign in without a return path', async () => {
    const agent = request.agent(app);
    const page = await agent.get('/login').set('Host', APP);
    const res = await agent
      .post('/vehicles')
      .set('Host', APP)
      .type('form')
      .send({ _csrf: csrfFrom(page.text), registrationNumber: 'T31 ABC' })
      .expect(303);
    assert.equal(res.headers.location, '/login');
  });

  test('US-PUB-02 AC2: after signing in from the prompt, I return to the page I started from', async () => {
    const agent = request.agent(app);
    const prompt = await agent.get('/vehicles/new?from=t31').set('Host', APP).expect(302);
    const res = await signInFrom(agent, prompt.headers.location);
    assert.equal(res.status, 302);
    assert.equal(res.headers.location, '/vehicles/new?from=t31');
    await agent.get('/vehicles/new?from=t31').set('Host', APP).expect(200);
  });

  test('US-PUB-02 AC2: the return path survives a wrong password', async () => {
    const agent = request.agent(app);
    const failed = await signInFrom(agent, '/login?next=%2Fvehicles%2Fnew', {
      password: 'not-the-password!',
    });
    assert.equal(failed.status, 401);
    assert.equal(nextFieldFrom(failed.text), '/vehicles/new');

    const res = await agent
      .post('/login')
      .set('Host', APP)
      .type('form')
      .send({
        _csrf: csrfFrom(failed.text),
        email: CUSTOMER.email,
        password: PASSWORD,
        next: nextFieldFrom(failed.text),
      });
    assert.equal(res.headers.location, '/vehicles/new');
  });

  test('US-AUTH-02: signing in without a return path goes to the dashboard (W-07)', async () => {
    const res = await signInFrom(request.agent(app), '/login');
    assert.equal(res.headers.location, '/dashboard');
  });

  test('US-PUB-02 AC3 [Sec], MS-APP-11: ?next=https://evil.example is ignored', async () => {
    const agent = request.agent(app);
    const page = await agent
      .get('/login?next=https%3A%2F%2Fevil.example')
      .set('Host', APP)
      .expect(200);
    assert.equal(nextFieldFrom(page.text), undefined);
    assert.equal(page.text.includes('evil.example'), false);

    // Even if the hidden field is edited, the POST checks it again
    const res = await signInFrom(agent, '/login', { next: 'https://evil.example' });
    assert.equal(res.status, 302);
    assert.equal(res.headers.location, '/dashboard');
  });

  test('US-PUB-02 AC3 [Sec]: other ways to point at another website are ignored too', async () => {
    for (const next of [
      '//evil.example',
      '/\\evil.example',
      '/\t/evil.example',
      'javascript:alert(1)',
    ]) {
      const res = await signInFrom(request.agent(app), '/login', { next });
      assert.equal(res.headers.location, '/dashboard', next);
    }
  });

  test('US-PUB-02 AC3 [Sec]: only same-site relative paths are accepted', () => {
    // Accepted, with any #fragment dropped
    assert.equal(safeReturnPath('/vehicles'), '/vehicles');
    assert.equal(safeReturnPath('/vehicles/new?x=1#top'), '/vehicles/new?x=1');
    // Refused: another website, or written to look like a path to one
    for (const bad of [
      'https://evil.example',
      'http://app.localhost/vehicles', // even our own site: only relative paths
      '//evil.example',
      '/\\evil.example',
      '\\\\evil.example',
      '/\t/evil.example',
      '/\n/evil.example',
      'javascript:alert(1)',
      'evil.example',
      ' /vehicles',
      '',
      '/'.padEnd(2049, 'a'),
      ['/vehicles', '/vehicles'], // ?next= given twice
      undefined,
      // The sign-in and sign-out pages themselves
      '/login',
      '/login?next=/vehicles',
      '/logout',
    ]) {
      assert.equal(safeReturnPath(bad), undefined, JSON.stringify(bad));
    }
  });

  test('NFR-SEC-03 [Sec]: a return path cannot break out of the hidden field', async () => {
    const page = await request(app)
      .get('/login?next=%2Fvehicles%3Fq%3D%22%3E%3Cscript%3E')
      .set('Host', APP)
      .expect(200);
    assert.equal(page.text.includes('"><script>'), false);
  });

  test('NFR-SEC-01: on the staff portal there is no customer sign-in prompt', async () => {
    await request(app).get('/vehicles').set('Host', 'staff.localhost').expect(404);
  });
});
