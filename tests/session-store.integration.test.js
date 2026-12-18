import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { after, test } from 'node:test';
import request from 'supertest';

process.env.APP_BASE_URL ||= 'http://app.localhost';
process.env.STAFF_BASE_URL ||= 'http://staff.localhost';
process.env.DATABASE_URL ||= 'postgresql://localhost/garage_test';
process.env.SESSION_SECRET ||= 'test-only-session-value';
process.env.NODE_ENV = 'development';
const APP_HOST = new URL(process.env.APP_BASE_URL).host;

const { query, closePool } = await import('../src/shared/db.js');
const { createApp } = await import('../src/app.js');
const { PostgresSessionStore, hashSessionId, revokeSession } =
  await import('../src/shared/session-store.js');

let schemaReady = false;
let schemaProbeError;
try {
  const { rows } = await query(
    `SELECT to_regclass('public.session') AS session_table,
            to_regclass('public.app_user') AS user_table`,
  );
  schemaReady = Boolean(rows[0]?.session_table && rows[0]?.user_table);
} catch {
  schemaProbeError = new Error('PostgreSQL or the migrated session schema is unavailable');
  // The existing CI workflow supplies PostgreSQL; local unit tests remain useful
  // when that service is not running.
}

const runningInCi = process.env.CI === 'true' || process.env.GITHUB_ACTIONS === 'true';
if (runningInCi && !schemaReady) {
  throw new Error('T-26.1 integration tests require the PostgreSQL-backed CI database', {
    cause: schemaProbeError,
  });
}

after(() => closePool());

function call(invoke) {
  return new Promise((resolve, reject) => {
    invoke((error, value) => (error ? reject(error) : resolve(value)));
  });
}

function sessionIdFromCookie(cookie) {
  const value = decodeURIComponent(cookie.split(';', 1)[0].split('=', 2)[1]);
  return value.slice(2).split('.', 1)[0];
}

function sessionState(portal = 'APP', userId = undefined) {
  return {
    cookie: { originalMaxAge: 1_800_000 },
    csrfToken: 'integration-csrf',
    portal,
    ...(userId ? { user: { id: userId, role: 'CUSTOMER' } } : {}),
  };
}

test(
  'T-26.1 PostgreSQL integration: session rows are hashed, time-bounded and revocable',
  { skip: !schemaReady && !runningInCi },
  async () => {
    const userId = randomUUID();
    const sessionSecret = `T26.1-${randomUUID()}`;
    let now = new Date('2026-12-15T10:00:00.000Z');
    const store = new PostgresSessionStore({
      db: { query },
      secret: sessionSecret,
      now: () => now,
    });
    const anonymousId = `anonymous-${randomUUID()}`;
    const authenticatedId = `authenticated-${randomUUID()}`;

    try {
      await query(
        `INSERT INTO app_user (id, email, role, status, email_verified_at)
         VALUES ($1, $2, 'CUSTOMER', 'ACTIVE', $3)`,
        [userId, `t26.1-${userId}@test.invalid`, now],
      );

      await call((done) =>
        store.set(
          anonymousId,
          { cookie: { originalMaxAge: 1_800_000 }, csrfToken: 'csrf', portal: 'APP' },
          done,
        ),
      );
      const { rows: anonymousRows } = await query(
        `SELECT token_hash, data, user_id FROM session WHERE token_hash = $1`,
        [hashSessionId(anonymousId, sessionSecret)],
      );
      assert.equal(anonymousRows[0].token_hash, hashSessionId(anonymousId, sessionSecret));
      assert.notEqual(anonymousRows[0].token_hash, anonymousId);
      assert.equal(anonymousRows[0].user_id, null);
      assert.match(anonymousRows[0].data.__sessionStore.createdAt, /^2026-/);
      const { rows: idleRows } = await query(
        `SELECT expires_at FROM session WHERE token_hash = $1`,
        [hashSessionId(anonymousId, sessionSecret)],
      );
      assert.equal(idleRows[0].expires_at.toISOString(), '2026-12-15T10:30:00.000Z');

      now = new Date('2026-12-15T21:59:59.000Z');
      await query(`UPDATE session SET expires_at = $2::timestamptz WHERE token_hash = $1`, [
        hashSessionId(anonymousId, sessionSecret),
        '2026-12-15T22:00:00.000Z',
      ]);
      const loadedAnonymous = await call((done) => store.load(anonymousId, done));
      await call((done) => store.touch(anonymousId, loadedAnonymous, done));
      const { rows: absoluteRows } = await query(
        `SELECT expires_at FROM session WHERE token_hash = $1`,
        [hashSessionId(anonymousId, sessionSecret)],
      );
      assert.equal(absoluteRows[0].expires_at.toISOString(), '2026-12-15T22:00:00.000Z');
      now = new Date('2026-12-15T22:00:01.000Z');
      assert.equal(await call((done) => store.get(anonymousId, done)), null);

      await call((done) =>
        store.set(
          authenticatedId,
          {
            cookie: { originalMaxAge: 1_800_000 },
            csrfToken: 'csrf',
            portal: 'APP',
            user: { id: userId, role: 'CUSTOMER' },
          },
          done,
        ),
      );
      const { rows: authenticatedRows } = await query(
        `SELECT user_id FROM session WHERE token_hash = $1`,
        [hashSessionId(authenticatedId, sessionSecret)],
      );
      assert.equal(authenticatedRows[0].user_id, userId);

      await query(`UPDATE app_user SET status = 'DISABLED' WHERE id = $1`, [userId]);
      assert.equal(await call((done) => store.get(authenticatedId, done)), null);
      await query(`UPDATE app_user SET status = 'DELETED' WHERE id = $1`, [userId]);
      assert.equal(await call((done) => store.get(authenticatedId, done)), null);

      await query(`DELETE FROM session WHERE token_hash = $1`, [
        hashSessionId(authenticatedId, sessionSecret),
      ]);
      await call((done) => store.destroy(anonymousId, done));
      assert.equal(await call((done) => store.get(anonymousId, done)), null);
    } finally {
      await query(
        `DELETE FROM session
         WHERE user_id = $1 OR token_hash = ANY($2::text[])`,
        [
          userId,
          [
            hashSessionId(anonymousId, sessionSecret),
            hashSessionId(authenticatedId, sessionSecret),
          ],
        ],
      ).catch(() => undefined);
      await query(`DELETE FROM app_user WHERE id = $1`, [userId]).catch(() => undefined);
    }
  },
);

test(
  'T26.1 PostgreSQL: revocation before insertion creates a non-revivable tombstone',
  { skip: !schemaReady && !runningInCi },
  async () => {
    const sessionId = `preinsert-${randomUUID()}`;
    const sessionSecret = `T26.1-${randomUUID()}`;
    const store = new PostgresSessionStore({
      db: { query },
      secret: sessionSecret,
      now: () => new Date('2026-12-15T10:00:00.000Z'),
    });

    try {
      await revokeSession(sessionId, {
        db: { query },
        secret: sessionSecret,
        now: () => new Date('2026-12-15T10:00:00.000Z'),
      });
      await assert.rejects(
        call((done) => store.set(sessionId, sessionState(), done)),
        (error) => error.code === 'SESSION_NOT_FOUND',
      );
      const { rows } = await query(`SELECT revoked_at FROM session WHERE token_hash = $1`, [
        hashSessionId(sessionId, sessionSecret),
      ]);
      assert.equal(rows.length, 1);
      assert.ok(rows[0].revoked_at);
    } finally {
      await query(`DELETE FROM session WHERE token_hash = $1`, [
        hashSessionId(sessionId, sessionSecret),
      ]).catch(() => undefined);
    }
  },
);

test(
  'T26.1 PostgreSQL: conflicting saves preserve the original creation timestamp in SQL',
  { skip: !schemaReady && !runningInCi },
  async () => {
    const sessionId = `timestamp-${randomUUID()}`;
    const sessionSecret = `T26.1-${randomUUID()}`;
    const originalCreatedAt = '2026-12-15T10:00:00.000Z';
    const store = new PostgresSessionStore({
      db: { query },
      secret: sessionSecret,
      now: () => new Date(originalCreatedAt),
    });

    try {
      await call((done) => store.set(sessionId, sessionState(), done));
      await query(`UPDATE session SET expires_at = $2::timestamptz WHERE token_hash = $1`, [
        hashSessionId(sessionId, sessionSecret),
        '2026-12-15T23:00:00.000Z',
      ]);
      const tampered = store.createSession(
        { sessionID: sessionId },
        {
          ...sessionState(),
          __sessionStore: { createdAt: '2026-12-16T10:00:00.000Z' },
        },
      );
      store.now = () => new Date('2026-12-15T21:59:59.000Z');
      await call((done) => store.set(sessionId, tampered, done));

      const { rows } = await query(`SELECT data, expires_at FROM session WHERE token_hash = $1`, [
        hashSessionId(sessionId, sessionSecret),
      ]);
      assert.equal(rows[0].data.__sessionStore.createdAt, originalCreatedAt);
      assert.equal(rows[0].expires_at.toISOString(), '2026-12-15T22:00:00.000Z');
    } finally {
      await query(`DELETE FROM session WHERE token_hash = $1`, [
        hashSessionId(sessionId, sessionSecret),
      ]).catch(() => undefined);
    }
  },
);

test(
  'T26.1 PostgreSQL: a revoked browser cookie cannot replay authentication',
  { skip: !schemaReady && !runningInCi },
  async () => {
    const userId = randomUUID();
    const app = createApp({
      db: { query },
      sessionNow: () => new Date('2026-12-15T10:00:00.000Z'),
    });
    const sessionSecret = process.env.SESSION_SECRET;
    let browserCookie;
    let sessionId;
    let replayCookie;

    try {
      await query(
        `INSERT INTO app_user (id, email, role, status, email_verified_at)
         VALUES ($1, $2, 'CUSTOMER', 'ACTIVE', now())`,
        [userId, `t26.1-replay-${userId}@test.invalid`],
      );
      const initial = await request(app).get('/').set('Host', APP_HOST).expect(200);
      browserCookie = initial.headers['set-cookie'][0].split(';', 1)[0];
      sessionId = sessionIdFromCookie(browserCookie);
      const store = new PostgresSessionStore({
        db: { query },
        secret: sessionSecret,
        now: () => new Date('2026-12-15T10:00:00.000Z'),
      });
      await call((done) => store.set(sessionId, sessionState('APP', userId), done));
      await request(app)
        .get('/vehicles/new')
        .set('Host', APP_HOST)
        .set('Cookie', browserCookie)
        .expect(200);

      await call((done) => store.destroy(sessionId, done));
      // Signed out again: sent to sign in (US-PUB-02, T-31.1) instead of reaching the page
      const replay = await request(app)
        .get('/vehicles/new')
        .set('Host', APP_HOST)
        .set('Cookie', browserCookie)
        .expect(302)
        .expect('Location', '/login?next=%2Fvehicles%2Fnew');
      replayCookie = replay.headers['set-cookie']?.[0]?.split(';', 1)[0];
      const { rows } = await query(`SELECT revoked_at FROM session WHERE token_hash = $1`, [
        hashSessionId(sessionId, sessionSecret),
      ]);
      assert.equal(rows.length, 1);
      assert.ok(rows[0].revoked_at);
      assert.notEqual(replayCookie, browserCookie);
    } finally {
      const hashes = [sessionId, replayCookie && sessionIdFromCookie(replayCookie)]
        .filter(Boolean)
        .map((id) => hashSessionId(id, sessionSecret));
      await query(`DELETE FROM session WHERE user_id = $1 OR token_hash = ANY($2::text[])`, [
        userId,
        hashes,
      ]).catch(() => undefined);
      await query(`DELETE FROM app_user WHERE id = $1`, [userId]).catch(() => undefined);
    }
  },
);
