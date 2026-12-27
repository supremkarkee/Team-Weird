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

const app = createApp({
  db: {
    async query(sql) {
      assert.match(sql, /INSERT INTO session AS current_session/);
      return { rowCount: 1 };
    },
  },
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
