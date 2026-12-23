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
