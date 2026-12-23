// T-58.3 / US-BK-12 / W-32: HTTP access and rendering integration tests.
// Fixture setup adapted from the existing W-29 day schedule tests.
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
  'technician_unavailability',
  'customer_profile',
  'vehicle',
  'booking',
];
const own = await createOwnSchema('w32_reassignment_access', tables);
const { pool } = await import('../../../shared/db.js');
const { createApp } = await import('../../../app.js');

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

function reassignmentUrl(id) {
  return '/admin/bookings/' + id + '/reassign';
}

async function openPage(id, user = admin) {
  const agent = await signedIn(user);
  return agent.get(reassignmentUrl(id)).set('Host', staffHost);
}

test('T-58.3: denies unauthenticated staff requests', async () => {
  const id = await addBooking();
  await request(app).get(reassignmentUrl(id)).set('Host', staffHost).expect(403);
});

for (const user of [tech, techAdmin, superAdmin]) {
  test('T-58.3: denies reassignment access to ' + user.role, async () => {
    const id = await addBooking();
    const response = await openPage(id, user);
    assert.equal(response.status, 403);
    assert.doesNotMatch(response.text, /Synthetic service/);
  });
}

test('T-58.3: hides reassignment from the customer portal', async () => {
  const id = await addBooking();
  const agent = await signedIn(customer);
  await agent.get(reassignmentUrl(id)).set('Host', customerHost).expect(404);
});

test('T-58.3: rejects forged administrator query parameters', async () => {
  const id = await addBooking();
  const agent = await signedIn(tech);
  await agent
    .get(reassignmentUrl(id))
    .query({ role: 'GARAGE_ADMIN', userId: admin.id })
    .set('Host', staffHost)
    .expect(403);
});

test('T-58.3: permits a garage administrator', async () => {
  const id = await addBooking();
  const response = await openPage(id);
  assert.equal(response.status, 200);
});

test('T-58.3: renders an HTML response', async () => {
  const id = await addBooking();
  const response = await openPage(id);
  assert.equal(response.status, 200);
  assert.match(response.headers['content-type'], /text\/html/);
});

test('T-58.3: prevents private booking page caching', async () => {
  const id = await addBooking();
  const response = await openPage(id);
  assert.equal(response.status, 200);
  assert.match(response.headers['cache-control'], /private/);
  assert.match(response.headers['cache-control'], /no-store/);
});

test('T-58.3: displays the selected service', async () => {
  const id = await addBooking({ service: 'Synthetic Full Service' });
  const response = await openPage(id);
  assert.equal(response.status, 200);
  assert.match(response.text, /Synthetic Full Service/);
});

test('T-58.3: displays the appointment time', async () => {
  const id = await addBooking({ start: 9, hours: 2 });
  const response = await openPage(id);
  assert.equal(response.status, 200);
  assert.match(response.text, /09:00/);
  assert.match(response.text, /11:00/);
});

test('T-58.3: renders a flagged booking', async () => {
  const id = await addBooking({ status: 'REASSIGNMENT_REQUIRED' });
  const response = await openPage(id);
  assert.equal(response.status, 200);
  assert.match(response.text, /booking-status-flagged/);
});

test('T-58.3: renders a confirmed booking', async () => {
  const id = await addBooking();
  const response = await openPage(id);
  assert.equal(response.status, 200);
  assert.match(response.text, /booking-status-confirmed/);
});

test('T-58.3: renders available technician names', async () => {
  const id = await addBooking();
  const response = await openPage(id);
  assert.equal(response.status, 200);
  assert.match(response.text, /Synthetic Technician 2/);
});

test('T-58.3: excludes occupied technicians from selection', async () => {
  const id = await addBooking();
  await addBooking({ bay: 2 });
  const response = await openPage(id);
  assert.equal(response.status, 200);
  assert.doesNotMatch(response.text, /Synthetic Technician 2/);
  assert.match(response.text, /Synthetic Technician 3/);
});

test('T-58.3: renders technician selection controls', async () => {
  const id = await addBooking();
  const response = await openPage(id);
  assert.equal(response.status, 200);
  assert.match(response.text, /name="technicianId"/);
});

test('T-58.3: renders an administrator reason field', async () => {
  const id = await addBooking();
  const response = await openPage(id);
  assert.equal(response.status, 200);
  assert.match(response.text, /name="reason"/);
  assert.match(response.text, /maxlength="500"/);
});

test('T-58.3: renders alternative appointment controls', async () => {
  const id = await addBooking();
  const response = await openPage(id);
  assert.equal(response.status, 200);
  assert.match(response.text, /name="day"/);
  assert.match(response.text, /name="time"/);
});

test('T-58.3: includes a non-empty CSRF token in the reassignment form', async () => {
  const id = await addBooking();
  const response = await openPage(id);
  assert.equal(response.status, 200);
  const forms = response.text.match(/<form\b[^>]*>[\s\S]*?<\/form>/gi) ?? [];
  const form = forms.find(
    (item) => item.includes(reassignmentUrl(id)) && /method="post"/i.test(item),
  );
  assert.ok(form);
  assert.match(form, /<input\b(?=[^>]*name="_csrf")(?=[^>]*value="[^"]+")[^>]*>/i);
});

test('T-58.3: excludes private administrator notes', async () => {
  const id = await addBooking();
  const response = await openPage(id);
  assert.equal(response.status, 200);
  assert.doesNotMatch(response.text, /PRIVATE_ADMIN_NOTE/);
});

test('T-58.3: escapes service names before HTML rendering', async () => {
  const id = await addBooking({ service: 'Service <em>Example</em>' });
  const response = await openPage(id);
  assert.equal(response.status, 200);
  assert.match(response.text, /&lt;em&gt;Example&lt;\/em&gt;/);
  assert.doesNotMatch(response.text, /<em>Example<\/em>/);
});

test('T-58.3: escapes technician names before HTML rendering', async () => {
  const id = await addBooking();
  await pool.query('UPDATE staff_profile SET full_name = $1 WHERE user_id = $2', [
    'Technician <em>Example</em>',
    technicians[1].id,
  ]);
  const response = await openPage(id);
  assert.equal(response.status, 200);
  assert.match(response.text, /&lt;em&gt;Example&lt;\/em&gt;/);
  assert.doesNotMatch(response.text, /<em>Example<\/em>/);
});

test('T-58.3: opening W-32 does not modify booking records', async () => {
  const id = await addBooking();
  const sql = 'SELECT to_jsonb(b) AS value FROM booking b ORDER BY id';
  const before = (await pool.query(sql)).rows;
  const response = await openPage(id);
  assert.equal(response.status, 200);
  const afterRead = (await pool.query(sql)).rows;
  assert.deepEqual(afterRead, before);
});

test('T-58.3: returns validation feedback for malformed alternative dates', async () => {
  const id = await addBooking();
  const agent = await signedIn();
  const response = await agent
    .get(reassignmentUrl(id))
    .query({ day: 'invalid-date', time: '10:00' })
    .set('Host', staffHost)
    .expect(400);
  assert.match(response.text, /role="alert"/);
});
