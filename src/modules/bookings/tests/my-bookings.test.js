// T-54, US-BK-07 (W-15): a customer's own bookings, through the real app against real
// PostgreSQL in a schema of this file's own (helpers/own-schema.js).
import assert from 'node:assert/strict';
import { after, before, beforeEach, describe, test } from 'node:test';
import request from 'supertest';

import { signInAs } from '../../../../tests/helpers/sign-in-as.js';
import { createOwnSchema } from './helpers/own-schema.js';

process.env.APP_BASE_URL = 'http://app.localhost';
process.env.STAFF_BASE_URL = 'http://staff.localhost';
process.env.NODE_ENV = 'development'; // plain-HTTP session cookies, as the other app tests

const TABLES = [
  'garage_config',
  'app_user',
  'booking',
  'service_record',
  'session',
  'security_event',
];
const own = await createOwnSchema('t54_list', TABLES);

const { pool } = await import('../../../shared/db.js');
const { createApp } = await import('../../../app.js');
const { listMyBookings } = await import('../my-bookings.js');
const { ForbiddenError } = await import('../../../shared/errors.js');

const HOST = 'app.localhost';
const ME = Object.freeze({ id: '00000000-0000-4000-8000-0000000054c1', role: 'CUSTOMER' });
const OTHER = Object.freeze({ id: '00000000-0000-4000-8000-0000000054c2', role: 'CUSTOMER' });
const ADMIN = Object.freeze({ id: '00000000-0000-4000-8000-0000000054a1', role: 'GARAGE_ADMIN' });
const SERVICE = '11111111-1111-4111-8111-1111111154a1';
const CAR = '33333333-3333-4333-8333-3333333354a1';

const app = createApp();

before(async () => {
  const { rows } = await pool.query(`SELECT current_setting('search_path') AS path`);
  assert.equal(rows[0].path, own.schema);
});

after(async () => {
  await pool.end();
  await own.drop();
});

let bay;
beforeEach(async () => {
  bay = 700;
  await pool.query(`TRUNCATE ${TABLES.join(', ')}`);
  await pool.query(
    `INSERT INTO garage_config (time_zone, operating_days, opening_time, closing_time,
       horizon_days, deposit_percent, self_cancel_minutes, max_active_bookings,
       max_checkout_holds, no_show_grace_minutes)
     VALUES ('Europe/London', 'MON-FRI', '09:00', '17:00', 60, 10, 120, 2, 1, 30)`,
  );
  await pool.query(
    `INSERT INTO app_user (id, email, role, status, email_verified_at) VALUES
       ($1, 't54-me@test.invalid', 'CUSTOMER', 'ACTIVE', now()),
       ($2, 't54-other@test.invalid', 'CUSTOMER', 'ACTIVE', now()),
       ($3, 't54-admin@test.invalid', 'GARAGE_ADMIN', 'ACTIVE', now())`,
    [ME.id, OTHER.id, ADMIN.id],
  );
});

/** A booking at 09:00 London on `day`, in a bay and with a time slot of its own. */
async function book({
  customer = ME.id,
  day = '2099-01-05',
  status = 'CONFIRMED',
  service = 'Full service',
  registration = 'AB12CDE',
} = {}) {
  bay += 1;
  const { rows } = await pool.query(
    `INSERT INTO booking (customer_id, vehicle_id, created_by, service_type_id,
       service_name_snapshot, duration_minutes_snapshot, price_pence_snapshot, deposit_pence,
       balance_pence, registration_snapshot, day, start_at, end_at, bay_number, technician_id,
       status, confirmed_at)
     VALUES ($1, $2, $1, $3, $4, 60, 6000, 600, 5400, $5, $6::date,
       ($6::date + time '09:00') AT TIME ZONE 'Europe/London',
       ($6::date + time '10:00') AT TIME ZONE 'Europe/London', $7::int,
       ('00000000-0000-4000-8000-0000000' || lpad($7::text, 5, '0'))::uuid, $8, now())
     RETURNING id`,
    [customer, CAR, SERVICE, service, registration, day, bay, status],
  );
  return rows[0].id;
}

async function signedIn(account = ME) {
  const agent = request.agent(app);
  await signInAs(agent, account);
  return (path) => agent.get(path).set('Host', HOST);
}

/** The table's data rows, each as the text of its cells. */
const rowsOf = (html) =>
  [...(html.match(/<tbody>([\s\S]*?)<\/tbody>/)?.[1] ?? '').matchAll(/<tr>([\s\S]*?)<\/tr>/g)].map(
    ([, row]) =>
      [...row.matchAll(/<td>([\s\S]*?)<\/td>/g)].map(([, cell]) =>
        // Whether en-GB dates have a comma after the weekday depends on the Node version.
        cell
          .replace(/<[^>]+>/g, '')
          .replace(',', '')
          .trim(),
      ),
  );
const services = (page) => rowsOf(page.text).map((cells) => cells[3]);

describe('T-54 / US-BK-07: My bookings', () => {
  test('W-15: each booking with its date, time, vehicle, service and status, latest first', async () => {
    await book({ day: '2099-01-05', service: 'Interim service' });
    await book({ day: '2099-07-06', status: 'COMPLETED', registration: 'XY99ZZZ' });
    const page = await (await signedIn())('/bookings').expect(200);
    const rows = rowsOf(page.text).map((cells) => cells.slice(0, 5));
    assert.deepEqual(rows, [
      ['Monday 6 July 2099', '09:00', 'XY99ZZZ', 'Full service', 'Completed'], // summer time
      ['Monday 5 January 2099', '09:00', 'AB12CDE', 'Interim service', 'Confirmed'],
    ]);
    assert.equal(page.headers['cache-control'], 'no-store');
  });

  test('BR-09: no technician or bay', async () => {
    await book();
    const page = await (await signedIn())('/bookings').expect(200);
    assert.doesNotMatch(page.text, /technician|\bbay\b/i);
    assert.ok(!rowsOf(page.text).flat().includes(String(bay)));
  });

  test('W-15: no bookings yet', async () => {
    const page = await (await signedIn())('/bookings').expect(200);
    assert.match(page.text, /You have no bookings yet/);
    assert.match(page.text, /href="\/book"/);
    assert.doesNotMatch(page.text, /<table>/);
  });

  test('W-15: no results for the filters, which stay filled in', async () => {
    await book();
    const page = await (
      await signedIn()
    )('/bookings?search=brakes&status=COMPLETED&fromDay=2099-01-01').expect(200);
    assert.match(page.text, /No bookings match your search/);
    assert.match(page.text, /value="brakes"/);
    assert.match(page.text, /value="COMPLETED" selected/);
    assert.match(page.text, /value="2099-01-01"/);
    assert.doesNotMatch(page.text, /<table>/);
  });

  test('US-BK-07 AC1: filter by status', async () => {
    await book({ service: 'A', status: 'CONFIRMED' });
    await book({ service: 'B', status: 'COMPLETED' });
    await book({ service: 'C', status: 'CUSTOMER_CANCELLED' });
    const get = await signedIn();
    assert.deepEqual(services(await get('/bookings?status=COMPLETED')), ['B']);
    assert.deepEqual(services(await get('/bookings?status=CUSTOMER_CANCELLED')), ['C']);
    assert.equal(services(await get('/bookings?status=')).length, 3, 'empty means no filter');
  });

  test('US-BK-07 AC1: filter by date, both days included', async () => {
    await book({ service: 'A', day: '2099-01-05' });
    await book({ service: 'B', day: '2099-01-06' });
    await book({ service: 'C', day: '2099-01-07' });
    const get = await signedIn();
    assert.deepEqual(services(await get('/bookings?fromDay=2099-01-06')), ['C', 'B']);
    assert.deepEqual(services(await get('/bookings?toDay=2099-01-06')), ['B', 'A']);
    assert.deepEqual(
      services(await get('/bookings?fromDay=2099-01-06&toDay=2099-01-06&status=CONFIRMED')),
      ['B'],
      'filters combine',
    );
  });

  test('W-15 search: registration ignoring spaces and case, or part of the service name', async () => {
    await book({ service: 'Full service', registration: 'AB12CDE' });
    await book({ service: 'Interim service', registration: 'XY99ZZZ' });
    const get = await signedIn();
    assert.deepEqual(services(await get('/bookings?search=ab12+cde')), ['Full service']);
    assert.deepEqual(services(await get('/bookings?search=INTERIM')), ['Interim service']);
    assert.equal(services(await get('/bookings?search=service')).length, 2);
  });

  test('NFR-SEC-02 [Sec]: SQL and wildcard characters in the search are plain text', async () => {
    await book();
    const get = await signedIn();
    for (const text of ["' OR '1'='1", '%', '_', '\\', "'; DROP TABLE booking; --"]) {
      const page = await get(`/bookings?search=${encodeURIComponent(text)}`).expect(200);
      assert.match(page.text, /No bookings match/, text);
    }
    assert.equal(services(await get('/bookings')).length, 1);
  });

  test('NFR-SEC-03 [Sec]: the search text is escaped on the page', async () => {
    const page = await (
      await signedIn()
    )(`/bookings?search=${encodeURIComponent('"><script>x()</script>')}`).expect(200);
    assert.doesNotMatch(page.text, /<script>x/);
  });

  test('US-BK-07 AC1 [Sec], SEC1: only my own bookings, whatever the URL says', async () => {
    await book({ service: 'Mine' });
    await book({ service: 'Theirs', customer: OTHER.id });
    const get = await signedIn();
    for (const query of ['', `?customerId=${OTHER.id}`, `?actor=${OTHER.id}&search=service`]) {
      assert.doesNotMatch((await get(`/bookings${query}`).expect(200)).text, /Theirs/, query);
    }
    assert.deepEqual(services(await get('/bookings')), ['Mine']);
    assert.deepEqual(services(await get('/bookings?search=theirs')), []);
  });

  test("US-BK-07 AC2 [Sec]: another customer's booking ID in the URL returns 403", async () => {
    const id = await book({ customer: OTHER.id });
    const get = await signedIn();
    await get(`/bookings/${id}`).expect(403); // W-16
    await get(`/bookings/${id}/cancel`).expect(403); // W-17
    await get(`/book/hold/${id}`).expect(403); // W-13, W-14
  });

  test('NFR-SEC-02 [Sec]: a bad filter is a 400 with a message, and lists nothing', async () => {
    await book();
    const get = await signedIn();
    for (const [query, message] of [
      ['status=DELETED', /Choose a status from the list/],
      ['fromDay=2099-02-30', /Enter a valid first date/],
      ['toDay=tomorrow', /Enter a valid last date/],
      ['fromDay=2099-01-06&toDay=2099-01-05', /on or before the last/],
      [`search=${'x'.repeat(101)}`, /100 characters or fewer/],
      ['status=CONFIRMED&status=COMPLETED', /Choose a status from the list/],
      ['search=a&search=b', /Enter a registration or service/],
    ]) {
      const page = await get(`/bookings?${query}`).expect(400);
      assert.match(page.text, message, query);
      assert.match(page.text, /There is a problem/);
      assert.doesNotMatch(page.text, /<table>|No bookings/, query);
    }
  });

  test('ended checkouts are listed only when that status is chosen', async () => {
    await book({ status: 'EXPIRED' });
    const get = await signedIn();
    assert.match((await get('/bookings')).text, /You have no bookings yet/);
    assert.equal(services(await get('/bookings?status=EXPIRED')).length, 1);
  });

  test('every status has a label and links to the page that shows it', async () => {
    const detail = (id) => `/bookings/${id}`; // W-16
    const checkout = (id) => `/book/hold/${id}`; // W-13
    const pages = {
      PENDING_PAYMENT: ['Checkout not finished', checkout],
      CONFIRMED: ['Confirmed', detail],
      REASSIGNMENT_REQUIRED: ['Being rearranged by the garage', detail],
      COMPLETED: ['Completed', detail],
      CUSTOMER_CANCELLED: ['Cancelled by you', detail],
      CANCELLED_ADMIN: ['Cancelled by the garage', detail],
      NO_SHOW: ['No-show', detail],
      UNRESOLVED: ['Not rearranged in time', detail],
      EXPIRED: ['Checkout ended', checkout],
    };
    const get = await signedIn();
    for (const [status, [label, href]] of Object.entries(pages)) {
      const id = await book({ status });
      const page = await get(`/bookings?status=${status}`).expect(200);
      const [row] = page.text.match(/<tbody>[\s\S]*<\/tbody>/);
      assert.ok(row.includes(`<td>${label}</td>`), status);
      assert.ok(row.includes(`href="${href(id)}"`), status);
    }
  });

  test('NFR-SEC-01 [Sec]: customers only, on the customer portal', async () => {
    const signedOut = await request(app).get('/bookings').set('Host', HOST);
    assert.equal(signedOut.status, 302);
    assert.equal(signedOut.headers.location, '/login?next=%2Fbookings');
    const staff = request.agent(app);
    await signInAs(staff, ADMIN);
    await staff.get('/bookings').set('Host', 'staff.localhost').expect(404);
    await assert.rejects(listMyBookings(ADMIN, {}), ForbiddenError);
  });
});
