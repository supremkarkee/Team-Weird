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
  'audit_event',
  'payment_transaction',
  'invoice',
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

// T-58.3 / W-32: HTTP POST security and submission behaviour.

function reschedulingUrl(id) {
  return '/admin/bookings/' + id + '/reschedule';
}

async function prepareSubmission(id) {
  const agent = await signedIn(admin);

  const page = await agent.get(reassignmentUrl(id)).set('Host', staffHost).expect(200);

  const input = page.text.match(/<input\b(?=[^>]*name="_csrf")[^>]*>/i);

  assert.ok(input, 'Expected a CSRF input');

  const token = input[0].match(/value="([^"]+)"/i);

  assert.ok(token, 'Expected a non-empty CSRF token');

  return { agent, csrf: token[1] };
}

async function bookingSnapshot(id) {
  const result = await pool.query('SELECT to_jsonb(b) AS value FROM booking b WHERE id = $1', [id]);

  return result.rows[0].value;
}

async function auditCount() {
  const result = await pool.query('SELECT COUNT(*)::integer AS total FROM audit_event');

  return result.rows[0].total;
}

async function alternativeDay() {
  const result = await pool.query(`
    SELECT to_char(d::date, 'YYYY-MM-DD') AS day
    FROM generate_series(
      (CURRENT_TIMESTAMP AT TIME ZONE 'Europe/London')::date + 1,
      (CURRENT_TIMESTAMP AT TIME ZONE 'Europe/London')::date + 14,
      interval '1 day'
    ) AS d
    WHERE EXTRACT(ISODOW FROM d) BETWEEN 1 AND 5
    ORDER BY d
    LIMIT 1
  `);

  return result.rows[0].day;
}

function submitForm(agent, url, fields) {
  return agent.post(url).set('Host', staffHost).type('form').send(fields);
}

function validReassignment(csrf) {
  return {
    _csrf: csrf,
    technicianId: technicians[1].id,
    reason: 'Administrator requested technician change',
  };
}

async function validRescheduling(csrf) {
  return {
    ...validReassignment(csrf),
    day: await alternativeDay(),
    time: '10:00',
    reason: 'Administrator requested appointment change',
  };
}

for (const action of ['reassign', 'reschedule']) {
  const urlFor = action === 'reassign' ? reassignmentUrl : reschedulingUrl;

  test(`T-58.3: ${action} rejects missing CSRF tokens`, async () => {
    const id = await addBooking();
    const { agent } = await prepareSubmission(id);

    const before = await bookingSnapshot(id);
    const auditBefore = await auditCount();

    const fields = await validRescheduling('unused');
    delete fields._csrf;

    await submitForm(agent, urlFor(id), fields).expect(403);

    assert.deepEqual(await bookingSnapshot(id), before);
    assert.equal(await auditCount(), auditBefore);
  });

  test(`T-58.3: ${action} rejects invalid CSRF tokens`, async () => {
    const id = await addBooking();
    const { agent } = await prepareSubmission(id);

    const before = await bookingSnapshot(id);

    await submitForm(agent, urlFor(id), await validRescheduling('invalid-token')).expect(403);

    assert.deepEqual(await bookingSnapshot(id), before);
  });

  test(`T-58.3: ${action} rejects another session's CSRF token`, async () => {
    const id = await addBooking();

    const first = await prepareSubmission(id);
    const second = await prepareSubmission(id);

    const before = await bookingSnapshot(id);

    await submitForm(second.agent, urlFor(id), await validRescheduling(first.csrf)).expect(403);

    assert.deepEqual(await bookingSnapshot(id), before);
  });

  test(`T-58.3: ${action} rejects an empty administrator reason`, async () => {
    const id = await addBooking();
    const { agent, csrf } = await prepareSubmission(id);

    const before = await bookingSnapshot(id);

    const response = await submitForm(agent, urlFor(id), {
      ...(await validRescheduling(csrf)),
      reason: '',
    }).expect(400);

    assert.match(response.text, /role="alert"/);
    assert.deepEqual(await bookingSnapshot(id), before);
  });

  test(`T-58.3: ${action} rejects whitespace-only reasons`, async () => {
    const id = await addBooking();
    const { agent, csrf } = await prepareSubmission(id);

    const before = await bookingSnapshot(id);

    await submitForm(agent, urlFor(id), {
      ...(await validRescheduling(csrf)),
      reason: '     ',
    }).expect(400);

    assert.deepEqual(await bookingSnapshot(id), before);
  });

  test(`T-58.3: ${action} rejects reasons exceeding 500 characters`, async () => {
    const id = await addBooking();
    const { agent, csrf } = await prepareSubmission(id);

    const before = await bookingSnapshot(id);

    await submitForm(agent, urlFor(id), {
      ...(await validRescheduling(csrf)),
      reason: 'A'.repeat(501),
    }).expect(400);

    assert.deepEqual(await bookingSnapshot(id), before);
  });

  test(`T-58.3: ${action} rejects malformed technician identifiers`, async () => {
    const id = await addBooking();
    const { agent, csrf } = await prepareSubmission(id);

    const before = await bookingSnapshot(id);

    await submitForm(agent, urlFor(id), {
      ...(await validRescheduling(csrf)),
      technicianId: 'invalid-identifier',
    }).expect(400);

    assert.deepEqual(await bookingSnapshot(id), before);
  });

  test(`T-58.3: ${action} rejects missing technician selection`, async () => {
    const id = await addBooking();
    const { agent, csrf } = await prepareSubmission(id);

    const before = await bookingSnapshot(id);

    const fields = await validRescheduling(csrf);
    delete fields.technicianId;

    await submitForm(agent, urlFor(id), fields).expect(400);

    assert.deepEqual(await bookingSnapshot(id), before);
  });
}

test('T-58.3: successful reassignment returns HTTP 303', async () => {
  const id = await addBooking();
  const { agent, csrf } = await prepareSubmission(id);

  const response = await submitForm(agent, reassignmentUrl(id), validReassignment(csrf)).expect(
    303,
  );

  assert.equal(response.headers.location, reassignmentUrl(id));

  const booking = await bookingSnapshot(id);

  assert.equal(booking.technician_id, technicians[1].id);
  assert.equal(booking.status, 'CONFIRMED');
});

test('T-58.3: reassignment restores a flagged booking', async () => {
  const id = await addBooking({
    status: 'REASSIGNMENT_REQUIRED',
  });

  const { agent, csrf } = await prepareSubmission(id);

  await submitForm(agent, reassignmentUrl(id), validReassignment(csrf)).expect(303);

  const booking = await bookingSnapshot(id);

  assert.equal(booking.status, 'CONFIRMED');
  assert.equal(booking.technician_id, technicians[1].id);
});

test('T-58.3: successful reassignment creates one audit event', async () => {
  const id = await addBooking();
  const { agent, csrf } = await prepareSubmission(id);

  const before = await auditCount();

  await submitForm(agent, reassignmentUrl(id), validReassignment(csrf)).expect(303);

  assert.equal(await auditCount(), before + 1);
});

test('T-58.3: reassignment retains financial information', async () => {
  const id = await addBooking();
  const { agent, csrf } = await prepareSubmission(id);

  const before = await bookingSnapshot(id);

  await submitForm(agent, reassignmentUrl(id), {
    ...validReassignment(csrf),
    pricePence: '1',
    depositPence: '0',
    balancePence: '0',
  }).expect(303);

  const updated = await bookingSnapshot(id);

  assert.equal(updated.price_pence_snapshot, before.price_pence_snapshot);
  assert.equal(updated.deposit_pence, before.deposit_pence);
  assert.equal(updated.balance_pence, before.balance_pence);
});

test('T-58.3: reassignment detects a newly occupied technician', async () => {
  const id = await addBooking();
  const { agent, csrf } = await prepareSubmission(id);

  await addBooking({ bay: 2 });

  const before = await bookingSnapshot(id);
  const auditBefore = await auditCount();

  const response = await submitForm(agent, reassignmentUrl(id), validReassignment(csrf)).expect(
    409,
  );

  assert.match(
    response.text,
    /The selected technician is no longer available\. Choose another technician\./,
  );

  assert.match(response.text, /role="alert"/);

  assert.match(response.text, /id="reassign-technician-error"/);

  assert.match(response.text, /aria-describedby="reassign-technician-error"/);

  assert.deepEqual(await bookingSnapshot(id), before);
  assert.equal(await auditCount(), auditBefore);
});

test('T-58.3: successful rescheduling returns HTTP 303', async () => {
  const id = await addBooking();
  const { agent, csrf } = await prepareSubmission(id);

  const fields = await validRescheduling(csrf);

  const response = await submitForm(agent, reschedulingUrl(id), fields).expect(303);

  assert.equal(response.headers.location, reassignmentUrl(id));

  const booking = await bookingSnapshot(id);

  assert.equal(booking.day, fields.day);
  assert.equal(booking.technician_id, technicians[1].id);
  assert.equal(booking.status, 'CONFIRMED');
});

test('T-58.3: rescheduling creates one audit event', async () => {
  const id = await addBooking();
  const { agent, csrf } = await prepareSubmission(id);

  const before = await auditCount();

  await submitForm(agent, reschedulingUrl(id), await validRescheduling(csrf)).expect(303);

  assert.equal(await auditCount(), before + 1);
});

test('T-58.3: rescheduling rejects invalid calendar dates', async () => {
  const id = await addBooking();
  const { agent, csrf } = await prepareSubmission(id);

  const before = await bookingSnapshot(id);

  await submitForm(agent, reschedulingUrl(id), {
    ...(await validRescheduling(csrf)),
    day: '2027-02-30',
  }).expect(400);

  assert.deepEqual(await bookingSnapshot(id), before);
});

test('T-58.3: rescheduling rejects non-hourly appointments', async () => {
  const id = await addBooking();
  const { agent, csrf } = await prepareSubmission(id);

  const before = await bookingSnapshot(id);

  await submitForm(agent, reschedulingUrl(id), {
    ...(await validRescheduling(csrf)),
    time: '10:30',
  }).expect(400);

  assert.deepEqual(await bookingSnapshot(id), before);
});

test('T-58.3: rescheduling rejects appointments before opening', async () => {
  const id = await addBooking();
  const { agent, csrf } = await prepareSubmission(id);

  const before = await bookingSnapshot(id);

  await submitForm(agent, reschedulingUrl(id), {
    ...(await validRescheduling(csrf)),
    time: '03:00',
  }).expect(400);

  assert.deepEqual(await bookingSnapshot(id), before);
});

test('T-58.3: rescheduling preserves the original duration', async () => {
  const id = await addBooking({ hours: 2 });
  const { agent, csrf } = await prepareSubmission(id);

  await submitForm(agent, reschedulingUrl(id), {
    ...(await validRescheduling(csrf)),
    durationMinutes: '15',
  }).expect(303);

  const booking = await bookingSnapshot(id);

  const duration = new Date(booking.end_at).getTime() - new Date(booking.start_at).getTime();

  assert.equal(duration, 120 * 60 * 1000);
});

// T-58.3: W-29 to W-32 navigation integration.

async function openSchedule(selectedDay = day) {
  const agent = await signedIn(admin);

  return agent.get('/schedule').query({ day: selectedDay }).set('Host', staffHost).expect(200);
}

test('T-58.3: confirmed future bookings display reassignment links', async () => {
  const id = await addBooking();
  const page = await openSchedule();

  assert.ok(page.text.includes(`href="${reassignmentUrl(id)}"`));
  assert.match(page.text, /Reassign or reschedule/);
});

test('T-58.3: flagged future bookings display reassignment links', async () => {
  const id = await addBooking({
    status: 'REASSIGNMENT_REQUIRED',
  });

  const page = await openSchedule();

  assert.ok(page.text.includes(`href="${reassignmentUrl(id)}"`));
});

for (const status of [
  'COMPLETED',
  'NO_SHOW',
  'CUSTOMER_CANCELLED',
  'CANCELLED_ADMIN',
  'EXPIRED',
  'UNRESOLVED',
]) {
  test(`T-58.3: ${status} bookings have no reassignment link`, async () => {
    const id = await addBooking({ status });

    const page = await openSchedule();

    assert.ok(!page.text.includes(`href="${reassignmentUrl(id)}"`));
  });
}

test('T-58.3: historical confirmed bookings have no reassignment link', async () => {
  const historicalDay = '2020-01-06';

  const id = await addBooking({
    selectedDay: historicalDay,
  });

  const page = await openSchedule(historicalDay);

  assert.ok(page.text.includes(`data-booking-id="${id}"`));
  assert.ok(!page.text.includes(`href="${reassignmentUrl(id)}"`));
});

test('T-58.3: historical flagged bookings have no reassignment link', async () => {
  const historicalDay = '2020-01-06';

  const id = await addBooking({
    selectedDay: historicalDay,
    status: 'REASSIGNMENT_REQUIRED',
  });

  const page = await openSchedule(historicalDay);

  assert.ok(page.text.includes(`data-booking-id="${id}"`));
  assert.ok(!page.text.includes(`href="${reassignmentUrl(id)}"`));
});

test('T-58.3: multi-hour bookings display one reassignment link', async () => {
  const id = await addBooking({ hours: 3 });

  const page = await openSchedule();

  const occurrences = page.text.split(`href="${reassignmentUrl(id)}"`).length - 1;

  assert.equal(occurrences, 1);
});

test('T-58.3: multiple eligible bookings have independent links', async () => {
  const first = await addBooking({ bay: 1 });
  const second = await addBooking({ bay: 2 });

  const page = await openSchedule();

  assert.ok(page.text.includes(`href="${reassignmentUrl(first)}"`));
  assert.ok(page.text.includes(`href="${reassignmentUrl(second)}"`));
});

test('T-58.3: mixed booking states restrict navigation correctly', async () => {
  const eligible = await addBooking({ bay: 1 });

  const ineligible = await addBooking({
    bay: 2,
    status: 'COMPLETED',
  });

  const page = await openSchedule();

  assert.ok(page.text.includes(`href="${reassignmentUrl(eligible)}"`));
  assert.ok(!page.text.includes(`href="${reassignmentUrl(ineligible)}"`));
});

test('T-58.3: navigation provides descriptive accessible labels', async () => {
  await addBooking({ service: 'Synthetic Maintenance' });

  const page = await openSchedule();

  assert.match(
    page.text,
    /aria-label="Reassign or reschedule Synthetic Maintenance at 09:00 with Synthetic Technician 1"/,
  );
});

test('T-58.3: navigation escapes service names in accessible labels', async () => {
  await addBooking({
    service: 'Maintenance <em>Example</em>',
  });

  const page = await openSchedule();

  assert.match(
    page.text,
    /aria-label="Reassign or reschedule Maintenance &lt;em&gt;Example&lt;\/em&gt;/,
  );

  assert.doesNotMatch(page.text, /Maintenance <em>Example<\/em>/);
});

test('T-58.3: administrator can navigate from schedule to W-32', async () => {
  const id = await addBooking({
    service: 'Navigation Test Service',
  });

  const agent = await signedIn(admin);

  const schedule = await agent.get('/schedule').query({ day }).set('Host', staffHost).expect(200);

  const link = schedule.text.match(/href="(\/admin\/bookings\/[^"]+\/reassign)"/);

  assert.ok(link);
  assert.equal(link[1], reassignmentUrl(id));

  const destination = await agent.get(link[1]).set('Host', staffHost).expect(200);

  assert.match(destination.text, /Navigation Test Service/);
  assert.match(destination.text, /name="technicianId"/);
  assert.match(destination.text, /name="reason"/);
});

test('T-58.3: schedule navigation leaves booking data unchanged', async () => {
  const id = await addBooking();

  const before = await bookingSnapshot(id);

  await openSchedule();
  const destination = await openPage(id);

  assert.equal(destination.status, 200);
  assert.deepEqual(await bookingSnapshot(id), before);
});

// T-58.3 / W-32: Booking summary and usability regression tests.

test('T-58.3: booking summary displays the assigned technician', async () => {
  const id = await addBooking();
  const page = await openPage(id);

  assert.equal(page.status, 200);
  assert.match(page.text, /<dt>Current technician<\/dt>\s*<dd>Synthetic Technician 1<\/dd>/);
});

test('T-58.3: booking summary displays the correct second technician', async () => {
  const id = await addBooking({ bay: 2 });
  const page = await openPage(id);

  assert.equal(page.status, 200);
  assert.match(page.text, /<dt>Current technician<\/dt>\s*<dd>Synthetic Technician 2<\/dd>/);
});

test('T-58.3: booking summary displays UK calendar dates', async () => {
  const id = await addBooking();
  const page = await openPage(id);

  assert.equal(page.status, 200);
  assert.match(page.text, /5 January 2099/);
});

test('T-58.3: booking date retains machine-readable ISO format', async () => {
  const id = await addBooking();
  const page = await openPage(id);

  assert.equal(page.status, 200);
  assert.match(page.text, /datetime="2099-01-05"/);
});

for (const hours of [1, 2, 3]) {
  test(`T-58.3: displays ${hours * 60} minute service duration`, async () => {
    const id = await addBooking({ hours });
    const page = await openPage(id);

    assert.equal(page.status, 200);

    assert.match(
      page.text,
      new RegExp('<dt>Service duration</dt>\\s*<dd>' + hours * 60 + ' minutes</dd>'),
    );
  });
}

test('T-58.3: schedule navigation preserves the booking date', async () => {
  const id = await addBooking();
  const page = await openPage(id);

  assert.equal(page.status, 200);
  assert.ok(page.text.includes(`href="/schedule?day=${day}"`));
});

test('T-58.3: booking summary displays the allocated service bay', async () => {
  const id = await addBooking({ bay: 3 });
  const page = await openPage(id);

  assert.equal(page.status, 200);
  assert.match(page.text, /<dd>Bay 3<\/dd>/);
});

test('T-58.3: assigned technician names are HTML escaped in the summary', async () => {
  const id = await addBooking();

  await pool.query('UPDATE staff_profile SET full_name = $1 WHERE user_id = $2', [
    'Technician <em>Example</em>',
    technicians[0].id,
  ]);

  const page = await openPage(id);

  assert.equal(page.status, 200);

  assert.match(
    page.text,
    /<dt>Current technician<\/dt>\s*<dd>Technician &lt;em&gt;Example&lt;\/em&gt;<\/dd>/,
  );

  assert.doesNotMatch(page.text, /Technician <em>Example<\/em>/);
});

test('T-58.3: flagged bookings retain technician and duration details', async () => {
  const id = await addBooking({
    status: 'REASSIGNMENT_REQUIRED',
    hours: 2,
  });

  const page = await openPage(id);

  assert.equal(page.status, 200);
  assert.match(page.text, /booking-status-flagged/);
  assert.match(page.text, /120 minutes/);
  assert.match(page.text, /<dt>Current technician<\/dt>\s*<dd>Synthetic Technician 1<\/dd>/);
});

test('T-58.3: proposed appointment displays a UK formatted date', async () => {
  const id = await addBooking();
  const selectedDay = await alternativeDay();

  const expectedDate = new Intl.DateTimeFormat('en-GB', {
    timeZone: 'UTC',
    day: 'numeric',
    month: 'long',
    year: 'numeric',
  }).format(new Date(selectedDay + 'T00:00:00Z'));

  const agent = await signedIn();

  const page = await agent
    .get(reassignmentUrl(id))
    .query({ day: selectedDay, time: '10:00' })
    .set('Host', staffHost)
    .expect(200);

  assert.ok(page.text.includes(expectedDate));
  assert.ok(page.text.includes(`value="${selectedDay}"`));
});

test('T-58.3: validation errors retain the original booking summary', async () => {
  const id = await addBooking({ hours: 2 });
  const { agent, csrf } = await prepareSubmission(id);

  const page = await submitForm(agent, reassignmentUrl(id), {
    ...validReassignment(csrf),
    reason: '',
  }).expect(400);

  assert.match(page.text, /120 minutes/);
  assert.match(page.text, /5 January 2099/);
  assert.match(page.text, /<dt>Current technician<\/dt>\s*<dd>Synthetic Technician 1<\/dd>/);
});

test('T-58.3: updated summary reflects a successful technician reassignment', async () => {
  const id = await addBooking();
  const { agent, csrf } = await prepareSubmission(id);

  await submitForm(agent, reassignmentUrl(id), validReassignment(csrf)).expect(303);

  const page = await agent.get(reassignmentUrl(id)).set('Host', staffHost).expect(200);

  assert.match(page.text, /<dt>Current technician<\/dt>\s*<dd>Synthetic Technician 2<\/dd>/);
});
