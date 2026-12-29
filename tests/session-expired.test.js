// US-AUTH-06, W-46: a timed-out session shows "You were signed out after inactivity", on both
// portals. Through the real app and garage_test; `sessionNow` is the session store's clock.
import assert from 'node:assert/strict';
import { after, before, beforeEach, describe, test } from 'node:test';
import request from 'supertest';

import { signInAs } from './helpers/sign-in-as.js';

process.env.APP_BASE_URL = 'http://app.localhost';
process.env.STAFF_BASE_URL = 'http://staff.localhost';
process.env.SESSION_SECRET ??= 'test-only-session-value';
process.env.NODE_ENV = 'development'; // plain-HTTP cookies for supertest

const { createApp } = await import('../src/app.js');
const { closePool, query } = await import('../src/shared/db.js');
const { revokeAllSessionsForUser } = await import('../src/shared/session-store.js');

const APP = 'app.localhost';
const STAFF = 'staff.localhost';
const CUSTOMER = { id: '00000000-0000-4000-8000-000000004601', role: 'CUSTOMER' };
const TECH_ADMIN = { id: '00000000-0000-4000-8000-000000004602', role: 'TECH_ADMIN' };
const MINUTE = 60_000;

let app;
let later = 0; // milliseconds the store's clock is ahead

before(async () => {
  app = createApp({ sessionNow: () => new Date(Date.now() + later) });
  for (const { id, role } of [CUSTOMER, TECH_ADMIN]) {
    await query(
      `INSERT INTO app_user (id, email, role, status, email_verified_at)
       VALUES ($1, $2, $3, 'ACTIVE', now()) ON CONFLICT (id) DO NOTHING`,
      [id, `${id}@test.invalid`, role],
    );
  }
});
beforeEach(() => {
  later = 0;
});
after(() => closePool());

const signedIn = (user) => signInAs(request.agent(app), user);

function assertExpiredPage(res, heading) {
  assert.equal(res.status, 401);
  assert.match(res.text, new RegExp(`<h1>${heading}</h1>`));
  assert.match(res.text, /You were signed out after inactivity\./);
  assert.match(res.text, /Sign in again/);
  assert.equal(res.headers['cache-control'], 'no-store');
}

async function deniedEvents() {
  const { rows } = await query(
    `SELECT count(*)::int AS n FROM security_event WHERE event_type = 'ACCESS_DENIED'`,
  );
  return rows[0].n;
}

describe('US-AUTH-06, W-46: session expired', () => {
  test('US-AUTH-06 AC1: a customer idle for 30 minutes sees W-46, with a way back', async () => {
    const agent = await signedIn(CUSTOMER);
    later = 29 * MINUTE;
    await agent.get('/bookings').set('Host', APP).expect(200);
    later += 31 * MINUTE;
    const res = await agent.get('/bookings?status=COMPLETED').set('Host', APP);
    assertExpiredPage(res, 'Session expired');
    // US-PUB-02 AC2: signing in again returns to the same page
    assert.ok(res.text.includes('href="/login?next=%2Fbookings%3Fstatus%3DCOMPLETED"'));
  });

  test('US-AUTH-06 AC1: staff idle for 15 minutes see the staff version, not a 403', async () => {
    for (const path of ['/logs', '/change-password', '/']) {
      later = 0;
      const agent = await signedIn(TECH_ADMIN);
      later = 16 * MINUTE;
      const before = await deniedEvents();
      const res = await agent.get(path).set('Host', STAFF);
      assertExpiredPage(res, 'Staff session expired');
      assert.match(res.text, /href="\/login"/);
      assert.equal(await deniedEvents(), before, 'a timeout is not an access-denied event');
    }
  });

  test('US-AUTH-06 AC2: an active session still ends at 12 hours', async () => {
    const agent = await signedIn(CUSTOMER);
    for (later = 0; later < 12 * 60 * MINUTE; later += 25 * MINUTE) {
      await agent.get('/bookings').set('Host', APP).expect(200);
    }
    later = 12 * 60 * MINUTE + MINUTE;
    assertExpiredPage(await agent.get('/bookings').set('Host', APP), 'Session expired');
  });

  test('US-AUTH-06 [Sec]: the old session is never accepted again', async () => {
    const agent = await signedIn(CUSTOMER);
    later = 31 * MINUTE;
    assert.equal((await agent.get('/bookings').set('Host', APP)).status, 401);
    const next = await agent.get('/bookings').set('Host', APP).expect(302);
    assert.equal(next.headers.location, '/login?next=%2Fbookings', 'then an ordinary visitor');
  });

  test('US-AUTH-06: a form posted after the timeout does nothing and shows W-46', async () => {
    const agent = await signedIn(CUSTOMER);
    const page = await agent.get('/vehicles/new').set('Host', APP).expect(200);
    const _csrf = page.text.match(/name="_csrf" value="([^"]+)"/)[1];
    later = 31 * MINUTE;
    const res = await agent.post('/vehicles').set('Host', APP).type('form').send({
      _csrf,
      registrationNumber: 'W46 POST',
      make: 'Ford',
      model: 'Focus',
      manufactureYear: '2020',
      fuelType: 'PETROL',
    });
    assertExpiredPage(res, 'Session expired');
    assert.match(res.text, /href="\/login"/); // a post is not replayed (US-PUB-02)
    const { rowCount } = await query(`SELECT 1 FROM vehicle WHERE owner_id = $1`, [CUSTOMER.id]);
    assert.equal(rowCount, 0);
  });

  test('public pages still open after a timeout', async () => {
    for (const path of ['/', '/login', '/signup']) {
      later = 0;
      const agent = await signedIn(CUSTOMER);
      later = 31 * MINUTE;
      await agent.get(path).set('Host', APP).expect(200);
    }
  });

  test('visitors, and sessions ended for another reason, are not told they were inactive', async () => {
    const visitor = request.agent(app);
    await visitor.get('/login').set('Host', APP).expect(200);
    later = 31 * MINUTE;
    await visitor.get('/bookings').set('Host', APP).expect(302);
    await request(app).get('/logs').set('Host', STAFF).expect(403);

    later = 0;
    const agent = await signedIn(CUSTOMER);
    await revokeAllSessionsForUser(CUSTOMER.id); // for example, a password change elsewhere
    later = 31 * MINUTE;
    await agent.get('/bookings').set('Host', APP).expect(302);
  });

  test('NFR-SEC-04 [Sec]: the cookie lasts the absolute limit and keeps its flags', async () => {
    for (const [host, hours, sameSite] of [
      [APP, 12, 'Lax'],
      [STAFF, 8, 'Strict'],
    ]) {
      const res = await request(app).get('/login').set('Host', host).expect(200);
      const cookie = res.headers['set-cookie'].find((c) => c.startsWith('sid='));
      const expires = new Date(cookie.match(/Expires=([^;]+)/)[1]).getTime();
      assert.ok(Math.abs(expires - Date.now() - hours * 60 * MINUTE) < MINUTE, cookie.slice(-90));
      assert.match(cookie, /HttpOnly/);
      assert.match(cookie, new RegExp(`SameSite=${sameSite}`));
      assert.doesNotMatch(cookie, /Domain=/);
    }
  });
});
