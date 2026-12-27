import assert from 'node:assert/strict';
import { after, test } from 'node:test';
import request from 'supertest';

process.env.APP_BASE_URL = 'https://app.localhost';
process.env.STAFF_BASE_URL = 'https://staff.localhost';
process.env.GATEWAY_PUBLIC_URL = 'https://pay.localhost';
process.env.TRUSTED_PROXY_IP = '127.0.0.1';
process.env.NODE_ENV = 'development';
process.env.DATABASE_URL ??= 'postgresql://localhost/garage_test';
process.env.SESSION_SECRET ??= 'test-only-session-value';

const { createApp } = await import('../src/app.js');
const { closePool } = await import('../src/shared/db.js');
after(() => closePool());

const sessions = new Map();
const app = createApp({
  db: {
    async query(sql, [sessionHash, , data, portal]) {
      if (sql.includes('SELECT s.data, s.portal')) {
        return { rows: [sessions.get(sessionHash)].filter(Boolean) };
      }
      if (sql.includes('INSERT INTO session AS current_session')) {
        sessions.set(sessionHash, { data: JSON.parse(data), portal });
      } else {
        assert.match(sql, /UPDATE session s/);
        assert.ok(sessions.has(sessionHash));
      }
      return { rowCount: 1 };
    },
  },
});

test('NFR-SEC-04: an existing HTTP session gets a Secure rolling cookie after upgrade', async () => {
  const initial = await request(app)
    .get('/login')
    .set('Host', 'app.localhost')
    .set('X-Forwarded-Proto', 'https')
    .expect(200);
  const [initialCookie] = initial.headers['set-cookie'];
  const session = [...sessions.values()].at(-1);
  session.data.cookie.secure = false;
  const resumed = await request(app)
    .get('/login')
    .set('Host', 'app.localhost')
    .set('X-Forwarded-Proto', 'https')
    .set('Cookie', initialCookie.split(';')[0])
    .expect(200);
  assert.match(resumed.headers['set-cookie'][0], /; Secure(?:;|$)/);
  assert.equal(resumed.headers['set-cookie'][0].split(';')[0], initialCookie.split(';')[0]);
});

test('NFR-SEC-04: trusted HTTPS issues host-only Secure cookies on both portals', async () => {
  for (const [host, path, sameSite] of [
    ['app.localhost', '/login', 'Lax'],
    ['staff.localhost', '/', 'Strict'],
  ]) {
    const response = await request(app)
      .get(path)
      .set('Host', host)
      .set('X-Forwarded-Proto', 'https')
      .expect(200)
      .expect('Strict-Transport-Security', /max-age=[1-9]/);
    const [cookie] = response.headers['set-cookie'];
    assert.match(cookie, /^sid=/);
    assert.match(cookie, /; Secure(?:;|$)/);
    assert.match(cookie, /; HttpOnly(?:;|$)/);
    assert.match(cookie, new RegExp(`; SameSite=${sameSite}(?:;|$)`));
    assert.doesNotMatch(cookie, /; Domain=/i);
  }
});

test('NFR-SEC-09: proxy trust is address-specific and HTTP does not issue a session cookie', async () => {
  const isTrusted = app.get('trust proxy fn');
  assert.equal(isTrusted('127.0.0.1', 0), true);
  assert.equal(isTrusted('127.0.0.2', 0), false);
  assert.equal(isTrusted('172.30.97.3', 0), false);
  const response = await request(app)
    .get('/login')
    .set('Host', 'app.localhost')
    .set('X-Forwarded-Proto', 'http')
    .expect(200);
  assert.equal(response.headers['set-cookie'], undefined);
});

test('T-97.4: checkout CSP allows the TLS mock gateway origin', async () => {
  await request(app)
    .get('/book/hold')
    .set('Host', 'app.localhost')
    .set('X-Forwarded-Proto', 'https')
    .expect('Content-Security-Policy', /form-action 'self' https:\/\/pay\.localhost(?:;|$)/);
});
