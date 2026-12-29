import { AsyncLocalStorage } from 'node:async_hooks';
import { createHmac } from 'node:crypto';
import session from 'express-session';
import { pool } from './db.js';

const { Store } = session;

export const SESSION_IDLE_TIMEOUTS_MS = Object.freeze({
  APP: 30 * 60 * 1000,
  STAFF: 15 * 60 * 1000,
});

export const SESSION_ABSOLUTE_TIMEOUTS_MS = Object.freeze({
  APP: 12 * 60 * 60 * 1000,
  STAFF: 8 * 60 * 60 * 1000,
});

const SESSION_METADATA_KEY = '__sessionStore';
const CREATED_AT = Symbol('sessionCreatedAt');
const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const PORTALS = new Set(['APP', 'STAFF']);
const PORTAL_ROLES = Object.freeze({
  APP: new Set(['CUSTOMER']),
  STAFF: new Set(['TECHNICIAN', 'GARAGE_ADMIN', 'TECH_ADMIN', 'SUPER_ADMIN']),
});
const APPROVED_SESSION_KEYS = new Set([
  'cookie',
  'csrfToken',
  'flashMessages',
  'portal',
  'signInStep',
  'user',
]);
const SAFE_CSRF_KEY = 'csrfToken';
const SENSITIVE_KEY_PATTERN =
  /^(?:password|passphrase|secret|credential|recovery|(?:email|signIn|mfa|oneTime)?code|rawToken|token|sessionId|session_id|sid)/i;

function asDate(value) {
  const date = value instanceof Date ? value : new Date(value);
  return Number.isNaN(date.getTime()) ? undefined : date;
}

function getNow(now) {
  const value = typeof now === 'function' ? now() : now;
  const date = asDate(value);
  if (!date) throw new TypeError('The session store clock must return a valid date');
  return date;
}

function sessionHash(sessionId, secret) {
  if (typeof sessionId !== 'string' || sessionId.length === 0) {
    throw new TypeError('The session ID must be a non-empty string');
  }
  return createHmac('sha256', secret).update(sessionId, 'utf8').digest('hex');
}

/**
 * Hash a session ID for use as SESSION.token_hash. The raw ID is never returned
 * or passed to PostgreSQL.
 *
 * @param {string} sessionId
 * @param {string} secret
 * @returns {string}
 */
export function hashSessionId(sessionId, secret) {
  return sessionHash(sessionId, secret);
}

function assertNoSecrets(value, seen = new Set()) {
  if (value === null || typeof value !== 'object') return;
  if (seen.has(value)) throw new TypeError('Session state must not contain cycles');
  seen.add(value);

  if (Array.isArray(value)) {
    for (const item of value) assertNoSecrets(item, seen);
  } else {
    for (const [key, child] of Object.entries(value)) {
      if (key !== SAFE_CSRF_KEY && SENSITIVE_KEY_PATTERN.test(key)) {
        throw new Error('Session state contains a prohibited secret field');
      }
      assertNoSecrets(child, seen);
    }
  }

  seen.delete(value);
}

function sessionPortal(sessionState) {
  const portal = sessionState?.portal;
  return PORTALS.has(portal) ? portal : undefined;
}

function sessionUserId(sessionState) {
  if (sessionState?.user == null) return null;
  const id = sessionState?.user?.id;
  const portal = sessionPortal(sessionState);
  const role = sessionState?.user?.role;
  if (typeof id !== 'string' || !UUID_PATTERN.test(id) || !PORTAL_ROLES[portal]?.has(role)) {
    throw sessionError('The session identity is invalid', 'SESSION_INVALID');
  }
  return id;
}

function storedCreatedAt(sessionState) {
  return asDate(sessionState?.[CREATED_AT] ?? sessionState?.[SESSION_METADATA_KEY]?.createdAt);
}

function sessionData(sessionState, createdAt) {
  assertNoSecrets(sessionState);
  const data = {};
  for (const [key, value] of Object.entries(sessionState)) {
    if (!APPROVED_SESSION_KEYS.has(key)) {
      throw new Error('Session state contains an unapproved field');
    }
    data[key] = value;
  }
  delete data[SESSION_METADATA_KEY];
  data[SESSION_METADATA_KEY] = { createdAt: createdAt.toISOString() };
  return data;
}

function attachCreatedAt(sessionState, createdAt) {
  Object.defineProperty(sessionState, CREATED_AT, {
    configurable: true,
    enumerable: false,
    value: createdAt,
    writable: false,
  });
  return sessionState;
}

function sessionError(message, code = 'SESSION_NOT_FOUND') {
  const error = new Error(message);
  error.code = code;
  return error;
}

function callbackPromise(callback, work) {
  Promise.resolve()
    .then(work)
    .then(
      (result) => callback(null, result),
      (error) => callback(error),
    );
}

/**
 * Revoke one session without deleting its row. Keeping revoked rows means a
 * concurrent save cannot turn the old token back into a live session.
 *
 * @param {string} sessionId
 * @param {{ db?: { query: Function }, secret: string, now?: Date|(() => Date) }} options
 * @returns {Promise<void>}
 */
export async function revokeSession(sessionId, { db = pool, secret, now = () => new Date() }) {
  const revokedAt = getNow(now);
  await db.query(
    `INSERT INTO session (token_hash, data, portal, expires_at, revoked_at)
     VALUES ($1, '{}'::jsonb, 'APP', $2::timestamptz, $2::timestamptz)
     ON CONFLICT (token_hash) DO UPDATE
     SET revoked_at = COALESCE(session.revoked_at, EXCLUDED.revoked_at)`,
    [sessionHash(sessionId, secret), revokedAt.toISOString()],
  );
}

/**
 * Revoke every session currently associated with an account.
 *
 * @param {string} userId
 * @param {{ db?: { query: Function }, now?: Date|(() => Date) }} [options]
 * @returns {Promise<void>}
 */
export async function revokeAllSessionsForUser(userId, { db = pool, now = () => new Date() } = {}) {
  if (typeof userId !== 'string' || !UUID_PATTERN.test(userId)) {
    throw new TypeError('The user ID must be a UUID');
  }
  const revokedAt = getNow(now);
  await db.query(
    `UPDATE session
     SET revoked_at = COALESCE(revoked_at, $2::timestamptz)
     WHERE user_id = $1 AND revoked_at IS NULL`,
    [userId, revokedAt.toISOString()],
  );
}

const currentRequest = new AsyncLocalStorage();

/**
 * US-AUTH-06, W-46: mount just before express-session. The store is not given the request, so this
 * lets it set `req.sessionExpired = true` when the request's session belonged to a signed-in user
 * and ran out of time. Such a session is still refused; the flag only chooses the page shown.
 */
export function noteExpiredSession(req, res, next) {
  currentRequest.run(req, next);
}

/**
 * PostgreSQL-backed express-session store for the ERD SESSION table.
 */
export class PostgresSessionStore extends Store {
  /**
   * @param {{ db?: { query: Function }, secret: string, now?: Date|(() => Date) }} options
   */
  constructor({ db = pool, secret, now = () => new Date() }) {
    super();
    if (typeof secret !== 'string' || secret.length === 0) {
      throw new TypeError('A session store secret is required');
    }
    this.db = db;
    this.secret = secret;
    this.now = now;
  }

  /** @override */
  createSession(req, sess) {
    const createdAt = asDate(sess?.[SESSION_METADATA_KEY]?.createdAt);
    const clean = { ...sess };
    delete clean[SESSION_METADATA_KEY];
    const createdSession = super.createSession(req, clean);
    return createdAt ? attachCreatedAt(createdSession, createdAt) : createdSession;
  }

  /** @override */
  get(sessionId, callback) {
    callbackPromise(callback, async () => {
      const checkedAt = getNow(this.now);
      const { rows } = await this.db.query(
        `SELECT s.data, s.portal, s.user_id, s.expires_at <= $2::timestamptz AS expired
         FROM session s
         LEFT JOIN app_user u ON u.id = s.user_id
         WHERE s.token_hash = $1
           AND s.revoked_at IS NULL
           AND (s.user_id IS NULL OR u.status = 'ACTIVE')`,
        [sessionHash(sessionId, this.secret), checkedAt.toISOString()],
      );
      const row = rows[0];
      if (row?.expired) {
        const req = currentRequest.getStore();
        if (req && row.user_id) req.sessionExpired = true;
        return null;
      }
      if (!row || !row.data || typeof row.data !== 'object') return null;

      const portal = sessionPortal(row.data);
      const createdAt = asDate(row.data[SESSION_METADATA_KEY]?.createdAt);
      if (!portal || portal !== row.portal || !createdAt) return null;
      return row.data;
    });
  }

  /** @override */
  set(sessionId, sess, callback) {
    callbackPromise(callback, async () => {
      const now = getNow(this.now);
      const portal = sessionPortal(sess);
      if (!portal) throw sessionError('The session portal is invalid', 'SESSION_INVALID');

      const createdAt = storedCreatedAt(sess) ?? now;
      const absoluteExpiry = new Date(createdAt.getTime() + SESSION_ABSOLUTE_TIMEOUTS_MS[portal]);
      const idleExpiry = new Date(now.getTime() + SESSION_IDLE_TIMEOUTS_MS[portal]);
      const expiresAt = idleExpiry < absoluteExpiry ? idleExpiry : absoluteExpiry;
      if (expiresAt <= now) throw sessionError('The session has expired');

      const data = sessionData(sess, createdAt);
      const userId = sessionUserId(sess);
      const { rowCount } = await this.db.query(
        `INSERT INTO session AS current_session (token_hash, user_id, data, portal, expires_at)
         SELECT $1, $2::uuid, $3::jsonb, $4, $5::timestamptz
         WHERE $2::uuid IS NULL
            OR EXISTS (SELECT 1 FROM app_user WHERE id = $2::uuid AND status = 'ACTIVE')
         ON CONFLICT (token_hash) DO UPDATE
         SET user_id = EXCLUDED.user_id,
             data = jsonb_set(
               EXCLUDED.data,
               '{__sessionStore,createdAt}',
               current_session.data #> '{__sessionStore,createdAt}',
               true
             ),
             portal = EXCLUDED.portal,
             expires_at = LEAST(
               EXCLUDED.expires_at,
               (current_session.data #>> '{__sessionStore,createdAt}')::timestamptz
                 + CASE current_session.portal
                     WHEN 'STAFF' THEN INTERVAL '8 hours'
                     ELSE INTERVAL '12 hours'
                   END
             )
         WHERE current_session.revoked_at IS NULL
           AND current_session.expires_at > $6::timestamptz
           AND current_session.data #>> '{__sessionStore,createdAt}' IS NOT NULL
           AND (EXCLUDED.user_id IS NULL OR EXISTS (
             SELECT 1 FROM app_user WHERE id = EXCLUDED.user_id AND status = 'ACTIVE'
           ))`,
        [
          sessionHash(sessionId, this.secret),
          userId,
          JSON.stringify(data),
          portal,
          expiresAt.toISOString(),
          now.toISOString(),
        ],
      );
      if (rowCount !== 1) throw sessionError('The session is no longer valid');
    });
  }

  /** @override */
  destroy(sessionId, callback) {
    callbackPromise(callback, () =>
      revokeSession(sessionId, {
        db: this.db,
        secret: this.secret,
        now: this.now,
      }),
    );
  }

  /** @override */
  touch(sessionId, sess, callback) {
    callbackPromise(callback, async () => {
      const now = getNow(this.now);
      const portal = sessionPortal(sess);
      if (!portal) throw sessionError('The session portal is invalid', 'SESSION_INVALID');
      const createdAt = storedCreatedAt(sess);
      if (!createdAt) throw sessionError('The session creation time is missing');

      const absoluteExpiry = new Date(createdAt.getTime() + SESSION_ABSOLUTE_TIMEOUTS_MS[portal]);
      const idleExpiry = new Date(now.getTime() + SESSION_IDLE_TIMEOUTS_MS[portal]);
      const expiresAt = idleExpiry < absoluteExpiry ? idleExpiry : absoluteExpiry;
      if (expiresAt <= now) throw sessionError('The session has expired');

      const { rowCount } = await this.db.query(
        `UPDATE session s
         SET expires_at = $2::timestamptz
         WHERE s.token_hash = $1
           AND s.revoked_at IS NULL
           AND s.expires_at > $3::timestamptz
           AND (s.user_id IS NULL OR EXISTS (
             SELECT 1 FROM app_user WHERE id = s.user_id AND status = 'ACTIVE'
           ))`,
        [sessionHash(sessionId, this.secret), expiresAt.toISOString(), now.toISOString()],
      );
      if (rowCount !== 1) throw sessionError('The session is no longer valid');
    });
  }
}
