import assert from 'node:assert/strict';
import { after, describe, test } from 'node:test';
import request from 'supertest';

if (!process.env.APP_BASE_URL) process.env.APP_BASE_URL = 'http://app.localhost:3000';
if (!process.env.STAFF_BASE_URL) process.env.STAFF_BASE_URL = 'http://staff.localhost:3000';
if (!process.env.DATABASE_URL) process.env.DATABASE_URL = 'postgresql://localhost/garage_test';
if (!process.env.SESSION_SECRET) process.env.SESSION_SECRET = 'test-only-session-value';
process.env.NODE_ENV = 'development';

const { createApp } = await import('../src/app.js');
const { closePool } = await import('../src/shared/db.js');
const {
  PostgresSessionStore,
  SESSION_ABSOLUTE_TIMEOUTS_MS,
  SESSION_IDLE_TIMEOUTS_MS,
  hashSessionId,
  revokeAllSessionsForUser,
  revokeSession,
} = await import('../src/shared/session-store.js');

const SECRET = 'store-test-secret';
const CUSTOMER_ID = '00000000-0000-4000-8000-000000000001';
const STAFF_ID = '00000000-0000-4000-8000-000000000002';
const APP_HOST = new URL(process.env.APP_BASE_URL).host;
const STAFF_HOST = new URL(process.env.STAFF_BASE_URL).host;

after(() => closePool());

class FakeDatabase {
  constructor() {
    this.sessions = new Map();
    this.accounts = new Map([
      [CUSTOMER_ID, 'ACTIVE'],
      [STAFF_ID, 'ACTIVE'],
    ]);
    this.securityEvents = [];
    this.failure = undefined;
  }

  async query(sql, values) {
    if (this.failure) throw this.failure;

    if (sql.includes('INSERT INTO security_event')) {
      this.securityEvents.push(values);
      return { rowCount: 1 };
    }

    if (sql.includes("VALUES ($1, '{}'::jsonb, 'APP'")) {
      const [tokenHash, revokedAt] = values;
      const row = this.sessions.get(tokenHash);
      if (row) {
        row.revokedAt ??= revokedAt;
      } else {
        this.sessions.set(tokenHash, {
          data: {},
          expiresAt: revokedAt,
          portal: 'APP',
          revokedAt,
          userId: null,
        });
      }
      return { rowCount: 1 };
    }

    if (sql.includes('SELECT s.data, s.portal')) {
      const row = this.sessions.get(values[0]);
      const checkedAt = new Date(values[1]);
      if (
        !row ||
        row.revokedAt ||
        new Date(row.expiresAt) <= checkedAt ||
        (row.userId && this.accounts.get(row.userId) !== 'ACTIVE')
      ) {
        return { rows: [] };
      }
      return { rows: [{ data: row.data, portal: row.portal }] };
    }

    if (sql.includes('INSERT INTO session')) {
      const [tokenHash, userId, dataJson, portal, expiresAt, checkedAt] = values;
      const existing = this.sessions.get(tokenHash);
      const accountActive = !userId || this.accounts.get(userId) === 'ACTIVE';
      if (!accountActive) return { rowCount: 0 };
      if (existing && (existing.revokedAt || new Date(existing.expiresAt) <= new Date(checkedAt))) {
        return { rowCount: 0 };
      }
      this.sessions.set(tokenHash, {
        data: JSON.parse(dataJson),
        expiresAt,
        portal,
        revokedAt: null,
        userId,
      });
      return { rowCount: 1 };
    }

    if (sql.includes('UPDATE session s')) {
      const [tokenHash, expiresAt, checkedAt] = values;
      const row = this.sessions.get(tokenHash);
      if (
        !row ||
        row.revokedAt ||
        new Date(row.expiresAt) <= new Date(checkedAt) ||
        (row.userId && this.accounts.get(row.userId) !== 'ACTIVE')
      ) {
        return { rowCount: 0 };
      }
      row.expiresAt = expiresAt;
      return { rowCount: 1 };
    }

    if (sql.includes('SET revoked_at')) {
      if (sql.includes('WHERE user_id = $1')) {
        let count = 0;
        for (const row of this.sessions.values()) {
          if (row.userId === values[0] && !row.revokedAt) {
            row.revokedAt = values[1];
            count += 1;
          }
        }
        return { rowCount: count };
      }
      const [tokenHash, revokedAt] = values;
      const row = this.sessions.get(tokenHash);
      if (row) row.revokedAt ??= revokedAt;
      return { rowCount: row ? 1 : 0 };
    }

    throw new Error(`Unexpected query in test fake: ${sql}`);
  }
}

function callbackResult(invoke) {
  return new Promise((resolve, reject) => {
    invoke((error, value) => (error ? reject(error) : resolve(value)));
  });
}

function callbackError(invoke) {
  return new Promise((resolve) => {
    invoke((error) => resolve(error));
  });
}

function sessionState(portal = 'APP', userId = null) {
  return {
    cookie: { httpOnly: true, originalMaxAge: SESSION_IDLE_TIMEOUTS_MS[portal] },
    csrfToken: 'csrf-test-value',
    portal,
    ...(userId ? { user: { id: userId, role: portal === 'APP' ? 'CUSTOMER' : 'TECHNICIAN' } } : {}),
  };
}

describe('PostgresSessionStore', () => {
  test('stores anonymous CSRF state with only a cryptographic session-ID hash', async () => {
    const db = new FakeDatabase();
    const store = new PostgresSessionStore({
      db,
      secret: SECRET,
      now: () => new Date('2026-12-15T10:00:00.000Z'),
    });
    const sessionId = 'raw-session-id-that-must-not-be-stored';

    await callbackResult((done) => store.set(sessionId, sessionState(), done));

    assert.deepEqual([...db.sessions.keys()], [hashSessionId(sessionId, SECRET)]);
    assert.equal(db.sessions.has(sessionId), false);
    assert.equal(db.sessions.values().next().value.data.csrfToken, 'csrf-test-value');
    assert.match(db.sessions.values().next().value.data.__sessionStore.createdAt, /^2026-/);
    assert.deepEqual(
      await callbackResult((done) => store.get(sessionId, done)),
      db.sessions.values().next().value.data,
    );
  });

  test('synchronises user_id and refuses disabled or deleted accounts', async () => {
    const db = new FakeDatabase();
    const store = new PostgresSessionStore({ db, secret: SECRET });
    const sessionId = 'authenticated-session';

    await callbackResult((done) => store.set(sessionId, sessionState('APP', CUSTOMER_ID), done));
    const row = db.sessions.get(hashSessionId(sessionId, SECRET));
    assert.equal(row.userId, CUSTOMER_ID);

    db.accounts.set(CUSTOMER_ID, 'DISABLED');
    assert.equal(await callbackResult((done) => store.get(sessionId, done)), null);
    db.accounts.set(CUSTOMER_ID, 'DELETED');
    assert.equal(await callbackResult((done) => store.get(sessionId, done)), null);
  });

  test('preserves absolute creation time while touch applies portal-specific idle limits', async () => {
    let current = new Date('2026-12-15T00:00:00.000Z');
    const db = new FakeDatabase();
    const store = new PostgresSessionStore({ db, secret: SECRET, now: () => current });
    const appId = 'app-timeout-session';
    const staffId = 'staff-timeout-session';

    await callbackResult((done) => store.set(appId, sessionState('APP'), done));
    await callbackResult((done) => store.set(staffId, sessionState('STAFF'), done));
    current = new Date('2026-12-15T00:14:00.000Z');
    const appSession = await callbackResult((done) => store.load(appId, done));
    const staffSession = await callbackResult((done) => store.load(staffId, done));
    await callbackResult((done) => store.touch(appId, appSession, done));
    await callbackResult((done) => store.touch(staffId, staffSession, done));

    assert.equal(
      db.sessions.get(hashSessionId(appId, SECRET)).expiresAt,
      '2026-12-15T00:44:00.000Z',
    );
    assert.equal(
      db.sessions.get(hashSessionId(staffId, SECRET)).expiresAt,
      '2026-12-15T00:29:00.000Z',
    );

    current = new Date('2026-12-15T11:59:59.000Z');
    db.sessions.get(hashSessionId(appId, SECRET)).expiresAt = '2026-12-15T12:00:00.000Z';
    await callbackResult((done) => store.touch(appId, appSession, done));
    assert.equal(
      db.sessions.get(hashSessionId(appId, SECRET)).expiresAt,
      new Date('2026-12-15T12:00:00.000Z').toISOString(),
    );
    assert.equal(SESSION_ABSOLUTE_TIMEOUTS_MS.APP, 12 * 60 * 60 * 1000);
    assert.equal(SESSION_ABSOLUTE_TIMEOUTS_MS.STAFF, 8 * 60 * 60 * 1000);
  });

  test('destroy revokes sessions and a concurrent save cannot revive the row', async () => {
    const db = new FakeDatabase();
    const store = new PostgresSessionStore({ db, secret: SECRET });
    const sessionId = 'revoked-session';
    await callbackResult((done) => store.set(sessionId, sessionState(), done));

    const oldSession = await callbackResult((done) => store.load(sessionId, done));
    await callbackResult((done) => store.destroy(sessionId, done));
    const saveError = await callbackError((done) => store.set(sessionId, oldSession, done));

    assert.equal(saveError.code, 'SESSION_NOT_FOUND');
    assert.equal(await callbackResult((done) => store.get(sessionId, done)), null);
    assert.ok(db.sessions.get(hashSessionId(sessionId, SECRET)).revokedAt);
  });

  test('revocation before the first insert leaves a non-revivable tombstone', async () => {
    const db = new FakeDatabase();
    const store = new PostgresSessionStore({ db, secret: SECRET });
    const sessionId = 'revoked-before-insert';

    await revokeSession(sessionId, { db, secret: SECRET });
    const saveError = await callbackError((done) => store.set(sessionId, sessionState(), done));

    assert.equal(saveError.code, 'SESSION_NOT_FOUND');
    assert.equal(await callbackResult((done) => store.get(sessionId, done)), null);
    assert.ok(db.sessions.get(hashSessionId(sessionId, SECRET)).revokedAt);
  });

  test('exports reusable account-wide revocation for password and account-management flows', async () => {
    const db = new FakeDatabase();
    const store = new PostgresSessionStore({ db, secret: SECRET });
    await callbackResult((done) =>
      store.set('customer-session', sessionState('APP', CUSTOMER_ID), done),
    );

    await revokeAllSessionsForUser(CUSTOMER_ID, {
      db,
      now: () => new Date('2026-12-15T10:00:00Z'),
    });

    assert.equal(await callbackResult((done) => store.get('customer-session', done)), null);
  });

  test('rejects secret-looking session fields and reports database failures through callbacks', async () => {
    const db = new FakeDatabase();
    const store = new PostgresSessionStore({ db, secret: SECRET });
    const secretError = await callbackError((done) =>
      store.set('secret-session', { ...sessionState(), password: 'never-store-me' }, done),
    );
    assert.match(secretError.message, /prohibited secret field/);
    assert.equal(db.sessions.size, 0);

    db.failure = new Error('database unavailable');
    const databaseError = await callbackError((done) => store.get('db-failure', done));
    assert.equal(databaseError.message, 'database unavailable');
  });

  test('rejects session fields outside the approved non-secret state', async () => {
    const db = new FakeDatabase();
    const store = new PostgresSessionStore({ db, secret: SECRET });
    const error = await callbackError((done) =>
      store.set('unapproved-session', { ...sessionState(), arbitraryState: true }, done),
    );
    assert.match(error.message, /unapproved field/);
    assert.equal(db.sessions.size, 0);
  });

  test('sets host-only portal cookie attributes and rejects a copied cookie on the other portal', async () => {
    const db = new FakeDatabase();
    const app = createApp({ db, sessionNow: () => new Date('2026-12-15T10:00:00.000Z') });

    // /login, not /: the customer home page (W-01, T-30.1) reads the garage module, which this
    // fake database does not answer. The sign-in page starts a session in the same way.
    const customer = await request(app).get('/login').set('Host', APP_HOST).expect(200);
    const customerCookie = customer.headers['set-cookie']?.[0];
    assert.match(customerCookie, /^sid=/);
    assert.match(customerCookie, /HttpOnly/);
    assert.match(customerCookie, /SameSite=Lax/);
    assert.doesNotMatch(customerCookie, /Domain=/i);
    assert.doesNotMatch(customerCookie, /Secure/);

    const staff = await request(app).get('/').set('Host', STAFF_HOST).expect(200);
    const staffCookie = staff.headers['set-cookie']?.[0];
    assert.match(staffCookie, /HttpOnly/);
    assert.match(staffCookie, /SameSite=Strict/);
    assert.doesNotMatch(staffCookie, /Domain=/i);

    await request(app)
      .get('/')
      .set('Host', STAFF_HOST)
      .set('Cookie', customerCookie.split(';')[0])
      .expect(403);
    assert.ok(db.securityEvents.some(([eventType]) => eventType === 'ACCESS_DENIED'));

    process.env.NODE_ENV = 'test';
    const secureApp = createApp({ db: new FakeDatabase() });
    const secureResponse = await request(secureApp)
      .get('/login')
      .set('Host', APP_HOST)
      .set('X-Forwarded-Proto', 'https') // A direct client cannot claim to be the TLS proxy.
      .expect(200);
    assert.equal(secureResponse.headers['set-cookie'], undefined);
  });
});
