// T-59.3 / US-BK-13 / W-33
// HTTP authorisation and cancellation interface integration.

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

const own = await createOwnSchema('w33_cancellation_access', tables, {
  sequences: ['invoice_number_seq', 'credit_note_number_seq'],
});

const { pool } = await import('../../../shared/db.js');
const { createApp } = await import('../../../app.js');

const app = createApp();

const staffHost = new URL(process.env.STAFF_BASE_URL).host;

const customerHost = new URL(process.env.APP_BASE_URL).host;

const day = '2099-01-05';

const admin = {
  id: randomUUID(),
  role: 'GARAGE_ADMIN',
};

const technician = {
  id: randomUUID(),
  role: 'TECHNICIAN',
};

const techAdmin = {
  id: randomUUID(),
  role: 'TECH_ADMIN',
};

const superAdmin = {
  id: randomUUID(),
  role: 'SUPER_ADMIN',
};

const customer = {
  id: randomUUID(),
  role: 'CUSTOMER',
};

after(async () => {
  await pool.end();
  await own.drop();
});

beforeEach(async () => {
  const result = await pool.query("SELECT current_setting('search_path') AS path");

  assert.equal(result.rows[0].path, own.schema);

  await pool.query(`TRUNCATE ${tables.join(', ')}`);

  await ensureGarageConfig(pool.query.bind(pool));

  await pool.query('INSERT INTO bay (bay_number) VALUES (1), (2)');

  for (const user of [admin, technician, techAdmin, superAdmin, customer]) {
    await pool.query(
      `INSERT INTO app_user (
        id, email, role, status
      ) VALUES ($1, $2, $3, 'ACTIVE')`,
      [user.id, `${user.id}@test.invalid`, user.role],
    );
  }

  await pool.query(
    `INSERT INTO staff_profile (
      user_id, full_name
    ) VALUES ($1, $2)`,
    [technician.id, 'Daniel Harris'],
  );
});

async function signedIn(user = admin) {
  return signInAs(request.agent(app), user);
}

async function addBooking({
  status = 'CONFIRMED',
  service = 'Basic Service',
  selectedDay = day,
  hours = 1,
} = {}) {
  const id = randomUUID();

  const startAt = new Date(`${selectedDay}T09:00:00Z`);

  const endAt = new Date(startAt.getTime() + hours * 3600000);

  await pool.query(
    `INSERT INTO booking (
      id,
      created_by,
      admin_note,
      service_type_id,
      service_name_snapshot,
      duration_minutes_snapshot,
      price_pence_snapshot,
      deposit_pence,
      balance_pence,
      day,
      start_at,
      end_at,
      bay_number,
      technician_id,
      status
    )
    VALUES (
      $1, $2, 'PRIVATE_ADMIN_NOTE', $3,
      $4, $5, 6000, 600, 5400,
      $6, $7, $8, 1, $9, $10
    )`,
    [
      id,
      admin.id,
      randomUUID(),
      service,
      hours * 60,
      selectedDay,
      startAt,
      endAt,
      technician.id,
      status,
    ],
  );

  return id;
}

function cancellationUrl(id) {
  return `/admin/bookings/${id}/cancel`;
}

async function openPage(id, user = admin) {
  const agent = await signedIn(user);

  return agent.get(cancellationUrl(id)).set('Host', staffHost);
}

test('T-59.3: denies unauthenticated cancellation access', async () => {
  const id = await addBooking();

  await request(app).get(cancellationUrl(id)).set('Host', staffHost).expect(403);
});

for (const user of [technician, techAdmin, superAdmin]) {
  test('T-59.3: denies cancellation access to ' + user.role, async () => {
    const id = await addBooking();

    const response = await openPage(id, user);

    assert.equal(response.status, 403);
    assert.doesNotMatch(response.text, /Basic Service/);
    assert.doesNotMatch(response.text, /PRIVATE_ADMIN_NOTE/);
  });
}

test('T-59.3: hides cancellation from the customer portal', async () => {
  const id = await addBooking();
  const agent = await signedIn(customer);

  await agent.get(cancellationUrl(id)).set('Host', customerHost).expect(404);
});

test('T-59.3: rejects forged administrator query parameters', async () => {
  const id = await addBooking();
  const agent = await signedIn(technician);

  await agent
    .get(cancellationUrl(id))
    .query({
      role: 'GARAGE_ADMIN',
      administratorId: admin.id,
    })
    .set('Host', staffHost)
    .expect(403);
});

test('T-59.3: permits authenticated garage administrator', async () => {
  const id = await addBooking();
  const response = await openPage(id);

  assert.equal(response.status, 200);
  assert.match(response.text, /Cancel booking/);
});

test('T-59.3: returns an HTML cancellation page', async () => {
  const id = await addBooking();
  const response = await openPage(id);

  assert.equal(response.status, 200);
  assert.match(response.headers['content-type'], /text\/html/);
});

test('T-59.3: prevents private cancellation page caching', async () => {
  const id = await addBooking();
  const response = await openPage(id);

  assert.equal(response.status, 200);
  assert.match(response.headers['cache-control'], /no-store/);
});

test('T-59.3: rejects an unknown booking identifier', async () => {
  const response = await openPage(randomUUID());

  assert.equal(response.status, 404);
});

test('T-59.3: rejects malformed booking identifiers', async () => {
  const response = await openPage('invalid-booking');

  assert.equal(response.status, 404);
});

test('T-59.3: excludes private administrator notes', async () => {
  const id = await addBooking();
  const response = await openPage(id);

  assert.equal(response.status, 200);
  assert.doesNotMatch(response.text, /PRIVATE_ADMIN_NOTE/);
});

test('T-59.3: permits flagged bookings', async () => {
  const id = await addBooking({
    status: 'REASSIGNMENT_REQUIRED',
  });

  const response = await openPage(id);

  assert.equal(response.status, 200);
  assert.match(response.text, /Reassignment required/);
});

test('T-59.3: permits eligible historical appointments', async () => {
  const id = await addBooking({
    selectedDay: '2020-01-06',
  });

  const response = await openPage(id);

  assert.equal(response.status, 200);
  assert.match(response.text, /Basic Service/);
});

test('T-59.3: opening cancellation does not modify booking records', async () => {
  const id = await addBooking();

  const original = await pool.query('SELECT * FROM booking WHERE id = $1', [id]);

  const response = await openPage(id);

  assert.equal(response.status, 200);

  const updated = await pool.query('SELECT * FROM booking WHERE id = $1', [id]);

  assert.deepEqual(updated.rows, original.rows);
});

async function prepareCancellation(id) {
  const agent = await signedIn(admin);

  const response = await agent.get(cancellationUrl(id)).set('Host', staffHost).expect(200);

  const form = response.text.match(/<form\b[^>]*class="cancellation-form"[^>]*>[\s\S]*?<\/form>/i);

  assert.ok(form, 'Cancellation form missing');

  const input = form[0].match(/<input\b(?=[^>]*name="_csrf")[^>]*>/i);

  assert.ok(input, 'CSRF input missing');

  const token = input[0].match(/value="([^"]+)"/i);

  assert.ok(token, 'CSRF token missing');

  return {
    agent,
    csrf: token[1],
  };
}

function submitCancellation(agent, id, fields) {
  return agent.post(cancellationUrl(id)).set('Host', staffHost).type('form').send(fields);
}

async function cancellationSnapshot(id) {
  const booking = await pool.query('SELECT * FROM booking WHERE id = $1', [id]);

  const payments = await pool.query(
    'SELECT * FROM payment_transaction WHERE booking_id = $1 ORDER BY id',
    [id],
  );

  const audit = await pool.query(
    `
      SELECT action, from_state, to_state, reason
      FROM audit_event
      WHERE entity_id = $1
        AND action = 'BOOKING_CANCELLED_BY_ADMIN'
      ORDER BY occurred_at
    `,
    [id],
  );

  return {
    booking: booking.rows,
    payments: payments.rows,
    audit: audit.rows,
  };
}

function validCancellation(csrf) {
  return {
    _csrf: csrf,
    reason: 'Workshop equipment maintenance',
    refundPercent: '0',
  };
}

test('T-59.3: cancellation form contains a non-empty CSRF token', async () => {
  const id = await addBooking();
  const { csrf } = await prepareCancellation(id);

  assert.equal(typeof csrf, 'string');
  assert.ok(csrf.length > 0);
});

test('T-59.3: rejects missing cancellation CSRF tokens', async () => {
  const id = await addBooking();
  const { agent } = await prepareCancellation(id);

  const before = await cancellationSnapshot(id);

  const fields = validCancellation('unused');
  delete fields._csrf;

  await submitCancellation(agent, id, fields).expect(403);

  assert.deepEqual(await cancellationSnapshot(id), before);
});

test('T-59.3: rejects invalid cancellation CSRF tokens', async () => {
  const id = await addBooking();
  const { agent } = await prepareCancellation(id);

  const before = await cancellationSnapshot(id);

  await submitCancellation(agent, id, validCancellation('invalid-token')).expect(403);

  assert.deepEqual(await cancellationSnapshot(id), before);
});

test('T-59.3: rejects cancellation tokens from another session', async () => {
  const id = await addBooking();

  const first = await prepareCancellation(id);
  const second = await prepareCancellation(id);

  assert.notEqual(first.csrf, second.csrf);

  const before = await cancellationSnapshot(id);

  await submitCancellation(first.agent, id, validCancellation(second.csrf)).expect(403);

  assert.deepEqual(await cancellationSnapshot(id), before);
});

for (const [label, reason] of [
  ['empty cancellation reason', ''],
  ['whitespace cancellation reason', '   '],
  ['excessive cancellation reason', 'a'.repeat(501)],
]) {
  test('T-59.3: HTTP rejects ' + label, async () => {
    const id = await addBooking();
    const { agent, csrf } = await prepareCancellation(id);

    const before = await cancellationSnapshot(id);

    const response = await submitCancellation(agent, id, {
      ...validCancellation(csrf),
      reason,
    }).expect(400);

    assert.match(response.text, /role="alert"/);
    assert.match(response.text, /id="reason-error"/);
    assert.match(response.text, /aria-invalid="true"/);

    assert.deepEqual(await cancellationSnapshot(id), before);
  });
}

for (const [label, refundPercent] of [
  ['negative refund percentage', '-1'],
  ['refund above 100 percent', '101'],
  ['decimal refund percentage', '50.5'],
  ['scientific notation refund', '1e2'],
  ['non-numeric refund', 'abc'],
  ['empty refund percentage', ''],
  ['percentage symbol', '50%'],
]) {
  test('T-59.3: HTTP rejects ' + label, async () => {
    const id = await addBooking();
    const { agent, csrf } = await prepareCancellation(id);

    const before = await cancellationSnapshot(id);

    const response = await submitCancellation(agent, id, {
      ...validCancellation(csrf),
      refundPercent,
    }).expect(400);

    assert.match(response.text, /role="alert"/);
    assert.match(response.text, /id="refund-error"/);
    assert.match(response.text, /aria-invalid="true"/);
    assert.match(response.text, /Workshop equipment maintenance/);

    assert.deepEqual(await cancellationSnapshot(id), before);
  });
}

test('T-59.3: rejects a missing refund percentage', async () => {
  const id = await addBooking();
  const { agent, csrf } = await prepareCancellation(id);

  const before = await cancellationSnapshot(id);

  await submitCancellation(agent, id, {
    _csrf: csrf,
    reason: 'Workshop closure',
  }).expect(400);

  assert.deepEqual(await cancellationSnapshot(id), before);
});

test('T-59.3: rejects a missing cancellation reason', async () => {
  const id = await addBooking();
  const { agent, csrf } = await prepareCancellation(id);

  const before = await cancellationSnapshot(id);

  await submitCancellation(agent, id, {
    _csrf: csrf,
    refundPercent: '50',
  }).expect(400);

  assert.deepEqual(await cancellationSnapshot(id), before);
});

test('T-59.3: displays both validation errors together', async () => {
  const id = await addBooking();
  const { agent, csrf } = await prepareCancellation(id);

  const before = await cancellationSnapshot(id);

  const response = await submitCancellation(agent, id, {
    _csrf: csrf,
    reason: '',
    refundPercent: '101',
  }).expect(400);

  assert.match(response.text, /id="reason-error"/);
  assert.match(response.text, /id="refund-error"/);
  assert.match(response.text, /href="#field-reason"/);
  assert.match(response.text, /href="#field-refundPercent"/);

  assert.deepEqual(await cancellationSnapshot(id), before);
});

async function performSuccessfulCancellation(id, overrides = {}) {
  const { agent, csrf } = await prepareCancellation(id);

  const response = await submitCancellation(agent, id, {
    ...validCancellation(csrf),
    ...overrides,
  });

  assert.equal(response.status, 303);

  return { agent, csrf, response };
}

test('T-59.3: successful cancellation returns HTTP 303', async () => {
  const id = await addBooking();

  const { response } = await performSuccessfulCancellation(id);

  assert.equal(response.status, 303);
});

test('T-59.3: successful cancellation redirects to the original schedule date', async () => {
  const id = await addBooking();

  const { response } = await performSuccessfulCancellation(id);

  assert.equal(response.headers.location, '/schedule?day=' + day);
});

test('T-59.3: HTTP cancellation persists the administrator cancellation state', async () => {
  const id = await addBooking();

  await performSuccessfulCancellation(id);

  const snapshot = await cancellationSnapshot(id);

  assert.equal(snapshot.booking[0].status, 'CANCELLED_ADMIN');
});

test('T-59.3: HTTP cancellation records the authenticated administrator', async () => {
  const id = await addBooking();

  await performSuccessfulCancellation(id);

  const snapshot = await cancellationSnapshot(id);

  assert.equal(snapshot.booking[0].cancelled_by, admin.id);

  assert.ok(snapshot.booking[0].cancelled_at);
});

test('T-59.3: HTTP cancellation trims and stores the administrator reason', async () => {
  const id = await addBooking();

  await performSuccessfulCancellation(id, {
    reason: '  Essential equipment maintenance  ',
  });

  const snapshot = await cancellationSnapshot(id);

  assert.equal(snapshot.booking[0].cancellation_reason, 'Essential equipment maintenance');
});

test('T-59.3: HTTP cancellation stores zero refund correctly', async () => {
  const id = await addBooking();

  await performSuccessfulCancellation(id);

  const snapshot = await cancellationSnapshot(id);

  assert.equal(snapshot.booking[0].cancellation_refund_percent, 0);

  assert.equal(snapshot.payments.length, 0);
});

test('T-59.3: successful HTTP cancellation creates one audit event', async () => {
  const id = await addBooking();

  await performSuccessfulCancellation(id);

  const snapshot = await cancellationSnapshot(id);

  assert.equal(snapshot.audit.length, 1);

  assert.equal(snapshot.audit[0].action, 'BOOKING_CANCELLED_BY_ADMIN');

  assert.equal(snapshot.audit[0].from_state, 'CONFIRMED');

  assert.equal(snapshot.audit[0].to_state, 'CANCELLED_ADMIN');

  assert.equal(snapshot.audit[0].reason, 'Workshop equipment maintenance');
});

test('T-59.3: HTTP cancellation supports reassignment-required bookings', async () => {
  const id = await addBooking({
    status: 'REASSIGNMENT_REQUIRED',
  });

  await performSuccessfulCancellation(id);

  const snapshot = await cancellationSnapshot(id);

  assert.equal(snapshot.booking[0].status, 'CANCELLED_ADMIN');

  assert.equal(snapshot.audit[0].from_state, 'REASSIGNMENT_REQUIRED');
});

test('T-59.3: HTTP cancellation permits an eligible historical appointment', async () => {
  const id = await addBooking({
    selectedDay: '2020-01-06',
  });

  const { response } = await performSuccessfulCancellation(id);

  assert.equal(response.headers.location, '/schedule?day=2020-01-06');

  const snapshot = await cancellationSnapshot(id);

  assert.equal(snapshot.booking[0].status, 'CANCELLED_ADMIN');
});

test('T-59.3: HTTP cancellation ignores forged administrator and financial fields', async () => {
  const id = await addBooking();

  await performSuccessfulCancellation(id, {
    administratorId: randomUUID(),
    cancelledBy: randomUUID(),
    depositPence: '999999',
    refundPence: '999999',
    pricePence: '999999',
    bookingStatus: 'COMPLETED',
  });

  const snapshot = await cancellationSnapshot(id);
  const booking = snapshot.booking[0];

  assert.equal(booking.cancelled_by, admin.id);
  assert.equal(booking.status, 'CANCELLED_ADMIN');
  assert.equal(Number(booking.deposit_pence), 600);
  assert.equal(Number(booking.price_pence_snapshot), 6000);
  assert.equal(booking.cancellation_refund_percent, 0);
  assert.equal(snapshot.payments.length, 0);
});

test('T-59.3: HTTP cancellation preserves service and appointment snapshots', async () => {
  const id = await addBooking();

  const before = await cancellationSnapshot(id);

  await performSuccessfulCancellation(id);

  const after = await cancellationSnapshot(id);

  for (const field of [
    'service_name_snapshot',
    'duration_minutes_snapshot',
    'price_pence_snapshot',
    'deposit_pence',
    'day',
    'start_at',
    'end_at',
  ]) {
    assert.deepEqual(after.booking[0][field], before.booking[0][field]);
  }
});

test('T-59.3: cancelled bookings cannot reopen the cancellation form', async () => {
  const id = await addBooking();

  await performSuccessfulCancellation(id);

  const response = await openPage(id);

  assert.equal(response.status, 409);
});

test('T-59.3: repeated cancellation cannot create additional financial or audit records', async () => {
  const id = await addBooking();

  const { agent, csrf } = await performSuccessfulCancellation(id);

  const before = await cancellationSnapshot(id);

  const response = await submitCancellation(agent, id, validCancellation(csrf));

  assert.ok([403, 409].includes(response.status));

  const after = await cancellationSnapshot(id);

  assert.deepEqual(after, before);
  assert.equal(after.audit.length, 1);
});

async function followCancellationRedirect(id) {
  const { agent, response } = await performSuccessfulCancellation(id);

  const location = response.headers.location;

  assert.equal(location, '/schedule?day=' + day);

  const schedule = await agent.get(location).set('Host', staffHost).expect(200);

  return { agent, schedule, location };
}

test('T-59.3: cancellation success notification appears after redirect', async () => {
  const id = await addBooking();

  const { schedule } = await followCancellationRedirect(id);

  assert.match(schedule.text, /The booking has been cancelled successfully\./);

  assert.match(schedule.text, /schedule-flash-success/);
  assert.match(schedule.text, /role="status"/);
});

test('T-59.3: cancellation notification disappears after refresh', async () => {
  const id = await addBooking();

  const { agent, schedule, location } = await followCancellationRedirect(id);

  assert.match(schedule.text, /The booking has been cancelled successfully\./);

  const refreshed = await agent.get(location).set('Host', staffHost).expect(200);

  assert.doesNotMatch(refreshed.text, /The booking has been cancelled successfully\./);
});

test('T-59.3: cancellation feedback remains isolated to the initiating session', async () => {
  const id = await addBooking();

  const { agent, response } = await performSuccessfulCancellation(id);

  const anotherSession = await signedIn(admin);

  const unrelated = await anotherSession
    .get(response.headers.location)
    .set('Host', staffHost)
    .expect(200);

  assert.doesNotMatch(unrelated.text, /The booking has been cancelled successfully\./);

  const original = await agent.get(response.headers.location).set('Host', staffHost).expect(200);

  assert.match(original.text, /The booking has been cancelled successfully\./);
});

test('T-59.3: cancellation feedback prevents private response caching', async () => {
  const id = await addBooking();

  const { schedule } = await followCancellationRedirect(id);

  assert.match(schedule.headers['cache-control'], /private/);

  assert.match(schedule.headers['cache-control'], /no-store/);
});

test('T-59.3: rejected cancellation does not display success feedback', async () => {
  const id = await addBooking();
  const { agent, csrf } = await prepareCancellation(id);

  await submitCancellation(agent, id, {
    _csrf: csrf,
    reason: '',
    refundPercent: '101',
  }).expect(400);

  const schedule = await agent.get('/schedule').query({ day }).set('Host', staffHost).expect(200);

  assert.doesNotMatch(schedule.text, /The booking has been cancelled successfully\./);

  const snapshot = await cancellationSnapshot(id);

  assert.equal(snapshot.booking[0].status, 'CONFIRMED');
  assert.equal(snapshot.audit.length, 0);
});

test('T-59.3: refreshing cancellation feedback creates no additional audit events', async () => {
  const id = await addBooking();

  const { agent, location } = await followCancellationRedirect(id);

  const before = await cancellationSnapshot(id);

  await agent.get(location).set('Host', staffHost).expect(200);

  const after = await cancellationSnapshot(id);

  assert.deepEqual(after, before);
  assert.equal(after.audit.length, 1);
});

async function openCancellationSchedule(selectedDay = day) {
  const agent = await signedIn(admin);

  return agent.get('/schedule').query({ day: selectedDay }).set('Host', staffHost).expect(200);
}

for (const status of ['CONFIRMED', 'REASSIGNMENT_REQUIRED']) {
  test('T-59.3: schedule provides cancellation navigation for ' + status, async () => {
    const id = await addBooking({ status });

    const response = await openCancellationSchedule();

    assert.ok(response.text.includes(cancellationUrl(id)));

    assert.match(response.text, /Cancel booking/);
  });
}

test('T-59.3: cancelled booking loses its cancellation link', async () => {
  const id = await addBooking();

  const { schedule } = await followCancellationRedirect(id);

  assert.ok(!schedule.text.includes(cancellationUrl(id)));

  assert.match(schedule.text, /Basic Service/);
});

test('T-59.3: multi-hour bookings display one cancellation link', async () => {
  const id = await addBooking({
    hours: 2,
    service: 'Comprehensive Service',
  });

  const response = await openCancellationSchedule();

  assert.equal(response.text.split(cancellationUrl(id)).length - 1, 1);
});

test('T-59.3: schedule cancellation link has a descriptive accessible label', async () => {
  await addBooking();

  const response = await openCancellationSchedule();

  assert.match(response.text, /Cancel Basic Service in Bay 1 at 09:00/);
});

test('T-59.3: schedule escapes cancellation service labels', async () => {
  await addBooking({
    service: '<strong>Test Service</strong>',
  });

  const response = await openCancellationSchedule();

  assert.ok(!response.text.includes('<strong>Test Service</strong>'));

  assert.ok(response.text.includes('&lt;strong&gt;'));
});

test('T-59.3: administrator navigates from schedule to cancellation page', async () => {
  const id = await addBooking();

  const agent = await signedIn(admin);

  const schedule = await agent.get('/schedule').query({ day }).set('Host', staffHost).expect(200);

  assert.ok(schedule.text.includes(cancellationUrl(id)));

  const page = await agent.get(cancellationUrl(id)).set('Host', staffHost).expect(200);

  assert.match(page.text, /Cancellation details/);
  assert.match(page.text, /Basic Service/);
});

test('T-59.3: opening schedule navigation preserves booking records', async () => {
  const id = await addBooking();

  const before = await cancellationSnapshot(id);

  await openCancellationSchedule();

  const after = await cancellationSnapshot(id);

  assert.deepEqual(after, before);
});

test('T-59.3: cancellation interface displays UK dates', async () => {
  const id = await addBooking();
  const response = await openPage(id);

  assert.equal(response.status, 200);
  assert.match(response.text, /5 January 2099/);
  assert.match(response.text, /datetime="2099-01-05"/);
});

test('T-59.3: cancellation interface displays London appointment times', async () => {
  const id = await addBooking();
  const response = await openPage(id);

  assert.match(response.text, /09:00/);
  assert.match(response.text, /10:00/);
  assert.match(response.text, /London time/);
});

test('T-59.3: cancellation interface displays service duration and bay', async () => {
  const id = await addBooking({ hours: 2 });
  const response = await openPage(id);

  assert.match(response.text, /120 minutes/);
  assert.match(response.text, /Bay 1/);
});

test('T-59.3: cancellation reason has an associated label and character limit', async () => {
  const id = await addBooking();
  const response = await openPage(id);

  assert.match(response.text, /for="field-reason"/);
  assert.match(response.text, /id="field-reason"/);
  assert.match(response.text, /maxlength="500"/);
  assert.match(response.text, /aria-describedby="reason-hint"/);
});

test('T-59.3: refund input exposes accessible percentage restrictions', async () => {
  const id = await addBooking();
  const response = await openPage(id);

  assert.match(response.text, /for="field-refundPercent"/);
  assert.match(response.text, /id="field-refundPercent"/);
  assert.match(response.text, /min="0"/);
  assert.match(response.text, /max="100"/);
  assert.match(response.text, /step="1"/);
  assert.match(response.text, /aria-describedby="refund-hint"/);
});

test('T-59.3: destructive cancellation control references its warning', async () => {
  const id = await addBooking();
  const response = await openPage(id);

  assert.match(response.text, /Confirm cancellation/);
  assert.match(response.text, /id="cancellation-warning"/);

  assert.match(response.text, /aria-describedby="cancellation-warning"/);
});

test('T-59.3: cancellation page provides deposit refund guidance', async () => {
  const id = await addBooking();
  const response = await openPage(id);

  assert.match(response.text, /No refund/);
  assert.match(response.text, /Partial refund/);
  assert.match(response.text, /Full refund/);
  assert.match(response.text, /Payment processing/);
  assert.match(response.text, /Audit record/);
});

test('T-59.3: return navigation preserves the selected schedule date', async () => {
  const id = await addBooking();
  const response = await openPage(id);

  assert.ok(response.text.includes('/schedule?day=' + day));

  assert.match(response.text, /Keep booking and return to schedule/);
});

test('T-59.3: cancellation interface escapes service names', async () => {
  const id = await addBooking({
    service: '<strong>Untrusted Service</strong>',
  });

  const response = await openPage(id);

  assert.ok(!response.text.includes('<strong>Untrusted Service</strong>'));

  assert.ok(response.text.includes('&lt;strong&gt;'));
});

test('T-59.3: validation feedback escapes retained administrator input', async () => {
  const id = await addBooking();

  const { agent, csrf } = await prepareCancellation(id);

  const response = await submitCancellation(agent, id, {
    _csrf: csrf,
    reason: '<em>Workshop closure</em>',
    refundPercent: '101',
  }).expect(400);

  assert.ok(!response.text.includes('<em>Workshop closure</em>'));

  assert.ok(response.text.includes('&lt;em&gt;'));
});
