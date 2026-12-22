// T-38.2: tests sign in through this helper now that the development sign-in stub
// (/__dev/sign-in) is gone. It is test code only; nothing in src/ uses it.
//
// It saves a signed-in session straight into the real PostgresSessionStore, then gives
// the supertest agent the matching signed `sid` cookie, so the app reads the session
// exactly as it would after a real sign-in (W-04, W-24). The account must already exist
// and be ACTIVE: the store refuses a session for any other account.
//
// The session store is imported inside the function, not at the top, so a test file can
// set DATABASE_URL (for example search_path=pg_temp) before the database pool is made.
import { createHmac, randomBytes } from 'node:crypto';

// Same idle timeouts as the session cookie in src/app.js.
const COOKIE_MAX_AGE_MS = Object.freeze({ APP: 30 * 60 * 1000, STAFF: 15 * 60 * 1000 });

// supertest sends every request to its own server on 127.0.0.1, whatever the Host header.
const TEST_SERVER_HOST = '127.0.0.1';

function signedCookieValue(sessionId, signingValue) {
  // express-session signs the cookie as "s:<id>.<HMAC-SHA256 in base64, no padding>".
  const signature = createHmac('sha256', signingValue)
    .update(sessionId)
    .digest('base64')
    .replace(/=+$/, '');
  return encodeURIComponent(`s:${sessionId}.${signature}`);
}

/**
 * Sign a supertest agent in as an existing account.
 * @param {import('supertest').Agent} agent from request.agent(app)
 * @param {{ id: string, role: string }} account e.g. AUTH_FIXTURES.CUSTOMER
 * @returns {Promise<import('supertest').Agent>} the same agent, now signed in
 */
export async function signInAs(agent, { id, role }) {
  const signingValue = process.env.SESSION_SECRET;
  if (!signingValue) throw new Error('Set SESSION_SECRET before signing in a test agent');

  const { PostgresSessionStore } = await import('../../src/shared/session-store.js');
  const store = new PostgresSessionStore({ secret: signingValue });

  const portal = role === 'CUSTOMER' ? 'APP' : 'STAFF';
  const maxAge = COOKIE_MAX_AGE_MS[portal];
  const sessionId = randomBytes(24).toString('base64url');

  await new Promise((resolve, reject) => {
    store.set(
      sessionId,
      {
        cookie: {
          originalMaxAge: maxAge,
          expires: new Date(Date.now() + maxAge).toISOString(),
          httpOnly: true,
          path: '/',
          sameSite: portal === 'STAFF' ? 'strict' : 'lax',
        },
        portal,
        user: { id, role },
      },
      (error) => (error ? reject(error) : resolve()),
    );
  });

  agent.jar.setCookie(
    `sid=${signedCookieValue(sessionId, signingValue)}; Path=/`,
    TEST_SERVER_HOST,
    '/',
  );
  return agent;
}
