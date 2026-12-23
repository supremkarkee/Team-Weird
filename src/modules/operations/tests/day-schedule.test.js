// W-29: the full app, real PostgreSQL reads and real Nunjucks templates. Only
// synthetic test data in this file's isolated garage_test schema is accessed.
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { after, beforeEach, test } from 'node:test';
import request from 'supertest';
import { createOwnSchema } from '../../bookings/tests/helpers/own-schema.js';
import { signInAs } from '../../../../tests/helpers/sign-in-as.js';
import { ensureGarageConfig } from '../../../../tests/helpers/garage-config.js';

const tables = [
  'app_user',
  'staff_profile',
  'session',
  'security_event',
  'garage_config',
  'bay',
  'calendar_day',
  'booking',
];
const own = await createOwnSchema('w29_schedule', tables);
const { pool } = await import('../../../shared/db.js');
const { createApp } = await import('../../../app.js');
const { loadDaySchedule } = await import('../service.js');
const { ForbiddenError } = await import('../../../shared/errors.js');
const app = createApp();
const staffHost = new URL(process.env.STAFF_BASE_URL).host;
const customerHost = new URL(process.env.APP_BASE_URL).host;
const day = '2099-01-05';
const admin = { id: randomUUID(), role: 'GARAGE_ADMIN' };
const tech = { id: randomUUID(), role: 'TECHNICIAN' };
const technicians = [
  tech,
  ...Array.from({ length: 3 }, () => ({
    id: randomUUID(),
    role: 'TECHNICIAN',
  })),
];
const techAdmin = { id: randomUUID(), role: 'TECH_ADMIN' };
const superAdmin = { id: randomUUID(), role: 'SUPER_ADMIN' };
const customer = { id: randomUUID(), role: 'CUSTOMER' };

after(async () => {
  await pool.end();
  await own.drop();
});

beforeEach(async () => {
  await pool.query(`TRUNCATE ${tables.join(', ')}`);
  await ensureGarageConfig(pool.query.bind(pool));
  await pool.query('INSERT INTO bay (bay_number) VALUES (1), (2), (3), (4)');
  for (const user of [admin, ...technicians, techAdmin, superAdmin, customer]) {
    await pool.query(
      "INSERT INTO app_user (id, email, role, status) VALUES ($1, $2, $3, 'ACTIVE')",
      [user.id, `${user.id}@test.invalid`, user.role],
    );
  }
  for (const [index, technician] of technicians.entries()) {
    await pool.query('INSERT INTO staff_profile (user_id, full_name) VALUES ($1, $2)', [
      technician.id,
      `Synthetic Technician ${index + 1}`,
    ]);
  }
});

async function signedIn(user = admin) {
  return signInAs(request.agent(app), user);
}

async function addBooking({
  bay = 1,
  start = 9,
  hours = 1,
  status = 'CONFIRMED',
  service = 'Synthetic service',
  selectedDay = day,
} = {}) {
  const id = randomUUID();
  const startAt = new Date(`${selectedDay}T00:00:00Z`);
  startAt.setUTCHours(start);
  const endAt = new Date(startAt.getTime() + hours * 3600000);
  await pool.query(
    `INSERT INTO booking (id, created_by, admin_note, service_type_id,
       service_name_snapshot, duration_minutes_snapshot, price_pence_snapshot,
       deposit_pence, balance_pence, day, start_at, end_at, bay_number, technician_id, status)
     VALUES ($1, $2, 'PRIVATE_ADMIN_NOTE', $3, $4, $5, 10000, 1000, 9000,
       $6, $7, $8, $9, $10, $11)`,
    [
      id,
      admin.id,
      randomUUID(),
      service,
      hours * 60,
      selectedDay,
      startAt,
      endAt,
      bay,
      technicians[(bay - 1) % technicians.length].id,
      status,
    ],
  );
  return id;
}

test('W-29: a busy day renders the bay/hour grid with technician, service and status', async () => {
  const ids = [];
  for (const [bay, start, hours] of [
    [1, 9, 2],
    [1, 11, 1],
    [2, 10, 3],
    [3, 9, 1],
    [4, 13, 2],
  ]) {
    ids.push(
      await addBooking({ bay, start, hours, service: `Service for bay ${bay} at ${start}` }),
    );
  }
  const before = (await pool.query('SELECT to_jsonb(b) AS value FROM booking b ORDER BY id')).rows;
  const agent = await signedIn();
  const page = await agent.get(`/schedule?day=${day}`).set('Host', staffHost).expect(200);
  assert.match(page.text, /Day schedule/);
  assert.match(page.text, /2099/);
  assert.match(page.text, /Europe\/London/);
  assert.match(page.text, /09:00–10:00/);
  assert.match(page.text, /16:00–17:00/);
  for (let number = 1; number <= 4; number++) {
    assert.match(page.text, new RegExp(`Synthetic Technician ${number}`));
  }
  assert.match(page.text, /Service for bay 2 at 10/);
  assert.match(page.text, /data-status="CONFIRMED"/);
  assert.match(page.text, /colspan="3"/);
  for (const id of ids) assert.equal(page.text.split(`data-booking-id="${id}"`).length - 1, 1);
  assert.doesNotMatch(page.text, /PRIVATE_ADMIN_NOTE/);
  assert.deepEqual(
    (await pool.query('SELECT to_jsonb(b) AS value FROM booking b ORDER BY id')).rows,
    before,
  );
});

test('W-29: an explicitly closed day renders Closed and its reason', async () => {
  await pool.query(
    "INSERT INTO calendar_day (day, is_closed, closure_reason) VALUES ($1, true, 'Workshop closed')",
    [day],
  );
  const page = await (
    await signedIn()
  )
    .get(`/schedule?day=${day}`)
    .set('Host', staffHost)
    .expect(200);
  assert.match(page.text, /Garage closed/);
  assert.match(page.text, /Workshop closed/);
  assert.doesNotMatch(page.text, /Day schedule grid/);
});

test('W-29: a non-operating weekday is closed without a closure-date row', async () => {
  const page = await (
    await signedIn()
  )
    .get('/schedule?day=2099-01-10')
    .set('Host', staffHost)
    .expect(200);
  assert.match(page.text, /Garage closed/);
  assert.match(page.text, /does not open on this weekday/);
});

test('W-29: an open empty day renders the grid and an empty-state message', async () => {
  const page = await (
    await signedIn()
  )
    .get(`/schedule?day=${day}`)
    .set('Host', staffHost)
    .expect(200);
  assert.match(page.text, /No bookings for this day/);
  assert.match(page.text, /Day schedule grid/);
  assert.match(page.text, /Bay 4/);
});

test('W-29 / BR-45: omitting the selector defaults to today in the garage time zone', async () => {
  const { rows } = await pool.query(
    "SELECT to_char(now() AT TIME ZONE 'Europe/London', 'YYYY-MM-DD') AS day",
  );
  const page = await (await signedIn()).get('/schedule').set('Host', staffHost).expect(200);
  assert.match(page.text, new RegExp(`value="${rows[0].day}"`));
  assert.match(page.text, /type="date"/);
});

test('W-29 [Sec]: invalid and repeated dates return a field error', async () => {
  const agent = await signedIn();
  for (const query of [
    'day=2099-02-30',
    'day=not-a-date',
    'day=0000-01-01',
    'day=2099-01-05&day=2099-01-06',
    'day=%27%20OR%201=1--',
  ]) {
    const page = await agent.get(`/schedule?${query}`).set('Host', staffHost).expect(400);
    assert.match(page.text, /There is a problem/);
    assert.match(page.text, /aria-invalid="true"/);
  }
});

test('W-29 [Sec]: anonymous requests and other staff roles cannot read the schedule', async () => {
  await request(app).get('/schedule').set('Host', staffHost).expect(403);
  for (const user of [tech, techAdmin, superAdmin]) {
    const agent = await signedIn(user);
    await agent.get(`/schedule?day=${day}&role=GARAGE_ADMIN`).set('Host', staffHost).expect(403);
    await assert.rejects(loadDaySchedule({ day }, user), ForbiddenError);
  }
});

test('W-29 [Sec]: the schedule is unavailable on the customer portal', async () => {
  const agent = await signedIn(customer);
  await agent.get(`/schedule?day=${day}`).set('Host', customerHost).expect(404);
});

test('W-29 / NFR-SEC-03: service names, staff names and closure reasons are escaped', async () => {
  await addBooking({ service: '<script>service()</script>' });
  await pool.query('UPDATE staff_profile SET full_name = $1 WHERE user_id = $2', [
    '<script>staff()</script>',
    tech.id,
  ]);
  const agent = await signedIn();
  const page = await agent.get(`/schedule?day=${day}`).set('Host', staffHost).expect(200);
  assert.match(page.text, /&lt;script&gt;service\(\)&lt;\/script&gt;/);
  assert.match(page.text, /&lt;script&gt;staff\(\)&lt;\/script&gt;/);
  assert.doesNotMatch(page.text, /<script>/);
  await pool.query(
    'INSERT INTO calendar_day (day, is_closed, closure_reason) VALUES ($1, true, $2)',
    [day, '<script>closed()</script>'],
  );
  const closed = await agent.get(`/schedule?day=${day}`).set('Host', staffHost).expect(200);
  assert.match(closed.text, /&lt;script&gt;closed\(\)&lt;\/script&gt;/);
});

test('W-29: history and active records can overlap without losing either booking', async () => {
  const first = await addBooking();
  const second = await addBooking({ status: 'CANCELLED_ADMIN' });
  const page = await (
    await signedIn()
  )
    .get(`/schedule?day=${day}`)
    .set('Host', staffHost)
    .expect(200);
  for (const id of [first, second])
    assert.equal(page.text.split(`data-booking-id="${id}"`).length - 1, 1);
  assert.match(page.text, /rowspan="2"/);
});
