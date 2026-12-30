// T-100, W-07: the customer's dashboard and navigation (US-BK-07, US-VEH-02), through the real
// app on real PostgreSQL in a schema of this file's own.
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { after, before, beforeEach, describe, test } from 'node:test';
import request from 'supertest';

import { signInAs } from '../../../../tests/helpers/sign-in-as.js';
import { createOwnSchema } from '../../bookings/tests/helpers/own-schema.js';

process.env.APP_BASE_URL = 'http://app.localhost';
process.env.STAFF_BASE_URL = 'http://staff.localhost';
process.env.SESSION_SECRET ??= 'test-only-session-value';

const TABLES = [
  'garage_config',
  'app_user',
  'customer_profile',
  'staff_profile',
  'vehicle',
  'bay',
  'calendar_day',
  'booking',
  'session',
  'security_event',
];
const own = await createOwnSchema('t100_dashboard', TABLES);
process.env.NODE_ENV = 'development'; // plain-HTTP cookies for supertest

const { pool } = await import('../../../shared/db.js');
const { ForbiddenError } = await import('../../../shared/errors.js');
const { createApp } = await import('../../../app.js');
const bookings = await import('../../bookings/index.js');

const APP = 'app.localhost';
const STAFF = 'staff.localhost';
const ME = { id: '00000000-0000-4000-8000-000000001001', role: 'CUSTOMER' };
const OTHER = { id: '00000000-0000-4000-8000-000000001002', role: 'CUSTOMER' };
const ADMIN = { id: '00000000-0000-4000-8000-000000001003', role: 'GARAGE_ADMIN' };
let app;

before(() => {
  app = createApp();
});

after(async () => {
  await pool.end();
  await own.drop();
});

beforeEach(async () => {
  await pool.query(`TRUNCATE ${TABLES.join(', ')}`);
  await pool.query(
    `INSERT INTO garage_config (time_zone, operating_days, opening_time, closing_time,
       horizon_days, deposit_percent, self_cancel_minutes, max_active_bookings,
       max_checkout_holds, no_show_grace_minutes)
     VALUES ('Europe/London', 'MON-FRI', '09:00', '17:00', 60, 10, 120, 2, 1, 30)`,
  );
  for (const { id, role } of [ME, OTHER, ADMIN]) {
    await pool.query(
      `INSERT INTO app_user (id, email, role, status, email_verified_at)
       VALUES ($1, $2, $3, 'ACTIVE', now())`,
      [id, `${id}@test.invalid`, role],
    );
  }
});

async function vehicle(ownerId, registration, { make = 'Ford', archived = false } = {}) {
  const { rows } = await pool.query(
    `INSERT INTO vehicle (owner_id, registration_number, make, model, manufacture_year, fuel_type,
       archived_at)
     VALUES ($1, $2, $3, 'Focus', 2020, 'PETROL', CASE WHEN $4 THEN now() END) RETURNING id`,
    [ownerId, registration, make, archived],
  );
  return rows[0].id;
}

/** A booking starting `startsIn` hours from now, for an hour. */
async function booking(customerId, startsIn, { status = 'CONFIRMED', plate = 'T100 CAR' } = {}) {
  const { rows } = await pool.query(
    `INSERT INTO booking (customer_id, vehicle_id, created_by, service_type_id,
       service_name_snapshot, duration_minutes_snapshot, price_pence_snapshot, deposit_pence,
       balance_pence, registration_snapshot, day, start_at, end_at, bay_number, technician_id,
       status, balance_status, expires_at)
     SELECT $1, $2, $1, $2, 'Full service', 60, 6000, 600, 5400, $3,
       (s AT TIME ZONE 'Europe/London')::date, s, s + interval '1 hour', 7, $4, $5, 'DEPOSIT_PAID',
       CASE WHEN $5 = 'PENDING_PAYMENT' THEN now() + interval '5 minutes' END
     FROM (SELECT now() + make_interval(mins => ($6::numeric * 60)::int) AS s) t RETURNING id`,
    [customerId, randomUUID(), plate, randomUUID(), status, startsIn],
  );
  return rows[0].id;
}

async function dashboard(user = ME) {
  const agent = await signInAs(request.agent(app), user);
  return agent.get('/dashboard').set('Host', APP);
}

describe('T-100, W-07: the dashboard', () => {
  test('W-07: a new customer with no vehicles is asked to add one first', async () => {
    const res = await dashboard();
    assert.equal(res.status, 200);
    assert.match(res.text, /Add a vehicle first/);
    assert.match(res.text, /href="\/vehicles\/new"/);
    assert.match(res.text, /You have no upcoming bookings/);
    assert.doesNotMatch(res.text, /href="\/book"/);
  });

  test('W-07: vehicles but no bookings: Book a service and the vehicles summary', async () => {
    await vehicle(ME.id, 'T100 ABC');
    await vehicle(ME.id, 'T100 OLD', { archived: true });
    const res = await dashboard();
    assert.match(res.text, /<a href="\/book">Book a service<\/a>/);
    assert.match(res.text, /T100 ABC: Ford Focus, 2020/);
    assert.doesNotMatch(res.text, /T100 OLD/, 'US-VEH-03: a removed vehicle is not shown');
    assert.match(res.text, /You have no upcoming bookings/);
    assert.doesNotMatch(res.text, /Add a vehicle first/);
    assert.equal(res.headers['cache-control'], 'no-store');
  });

  test('US-BK-07: upcoming bookings, soonest first; past and finished ones are left out', async () => {
    const later = await booking(ME.id, 48);
    const flagged = await booking(ME.id, 24, { status: 'REASSIGNMENT_REQUIRED' });
    const underWay = await booking(ME.id, -0.5);
    const hidden = [await booking(ME.id, -3)];
    for (const status of ['COMPLETED', 'NO_SHOW', 'CUSTOMER_CANCELLED', 'CANCELLED_ADMIN']) {
      hidden.push(
        await booking(ME.id, 72, { status, plate: status.slice(0, 7) }).catch(() => null),
      );
    }
    const res = await dashboard();
    const shown = [...res.text.matchAll(/href="\/bookings\/([0-9a-f-]{36})"/g)].map((m) => m[1]);
    assert.deepEqual(shown, [underWay, flagged, later]);
    assert.ok(hidden.every((id) => id && !res.text.includes(id)));
    assert.match(res.text, /Being rearranged by the garage/);
    // BR-09: no bay or technician
    assert.doesNotMatch(res.text, /technician|\bbay\b/i);
  });

  test('US-BK-07 AC1 [Sec], US-VEH-02 AC1: only my own bookings and vehicles', async () => {
    await vehicle(OTHER.id, 'T100 NOT');
    const theirs = await booking(OTHER.id, 24, { plate: 'T100 NOT' });
    const agent = await signInAs(request.agent(app), ME);
    const res = await agent
      .get(`/dashboard?customerId=${OTHER.id}&id=${OTHER.id}`)
      .set('Host', APP);
    assert.equal(res.status, 200);
    assert.ok(!res.text.includes(theirs) && !res.text.includes('T100 NOT'));
  });

  test('NFR-SEC-03 [Sec]: vehicle details are escaped', async () => {
    await vehicle(ME.id, 'T100 XSS', { make: '<script>alert(1)</script>' });
    const res = await dashboard();
    assert.ok(!res.text.includes('<script>alert'));
    assert.match(res.text, /&lt;script&gt;alert/);
  });

  test('US-PUB-02 AC1, AC2: signed out, I am sent to sign in and back', async () => {
    const res = await request(app).get('/dashboard').set('Host', APP).expect(302);
    assert.equal(res.headers.location, '/login?next=%2Fdashboard');
  });

  test('NFR-SEC-01 [Sec]: customers only, and not on the staff portal', async () => {
    const admin = await signInAs(request.agent(app), ADMIN);
    await admin.get('/dashboard').set('Host', STAFF).expect(404);
    for (const actor of [ADMIN, { id: randomUUID(), role: 'TECHNICIAN' }, null, undefined]) {
      await assert.rejects(bookings.listUpcoming(actor), ForbiddenError);
    }
  });
});

describe('T-100: navigation', () => {
  const nav = (html, label) =>
    [
      ...html
        .match(new RegExp(`<nav aria-label="${label}">([\\s\\S]*?)</nav>`))[1]
        .matchAll(/href="([^"]+)"/g),
    ].map((m) => m[1]);

  test('W-07: every customer page links to the main pages and has Sign out', async () => {
    const agent = await signInAs(request.agent(app), ME);
    for (const path of ['/dashboard', '/bookings', '/vehicles', '/profile/email']) {
      const { text } = await agent.get(path).set('Host', APP).expect(200);
      assert.deepEqual(
        nav(text, 'Customer navigation'),
        ['/dashboard', '/bookings', '/vehicles', '/profile'],
        path,
      );
      assert.match(text, /action="\/logout"/);
    }
  });

  test('US-BK-17: the garage admin can reach Garage settings from the menu', async () => {
    const agent = await signInAs(request.agent(app), ADMIN);
    const { text } = await agent.get('/admin/bookings').set('Host', STAFF).expect(200);
    assert.ok(nav(text, 'Staff navigation').includes('/settings'));
  });
});
