// T-52.3 (#90): US-STF-02 AC2, US-STF-03 AC2, US-BK-18, BR-33, BR-34. Disabling a technician,
// or moving one to another role, through W-39 hands every future booking to the real
// bookings.flagForReassignment (T-94): moved to a free technician where possible, flagged
// for the garage admin otherwise. A schema of the test's own on garage_test.
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { after, beforeEach, test } from 'node:test';
import request from 'supertest';
import { signInAs } from '../../../../tests/helpers/sign-in-as.js';
import { ensureGarageConfig } from '../../../../tests/helpers/garage-config.js';
import { createOwnSchema } from '../../bookings/tests/helpers/own-schema.js';

process.env.NODE_ENV = 'development'; // plain-HTTP cookies for supertest
const own = await createOwnSchema('t52', [
  'calendar_day',
  'garage_config',
  'technician_unavailability',
  'booking',
  'app_user',
  'staff_profile',
  'session',
  'security_event',
  'audit_event',
]);
const { pool } = await import('../../../shared/db.js');
const { createApp } = await import('../../../app.js');

const STAFF = new URL(process.env.STAFF_BASE_URL).host;
const HOME = '/staff-accounts';
const DAY = '2099-07-06'; // a Monday in summer: London is UTC+1
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

const techAdmin = { id: randomUUID(), role: 'TECH_ADMIN' };
const garageAdmin = { id: randomUUID(), role: 'GARAGE_ADMIN' };
const tech = { id: randomUUID(), role: 'TECHNICIAN' };
const other = { id: randomUUID(), role: 'TECHNICIAN' };
const app = createApp();

after(async () => {
  await pool.end();
  await own.drop();
});

beforeEach(async () => {
  await pool.query(
    `TRUNCATE calendar_day, garage_config, technician_unavailability, booking, app_user,
       staff_profile, session, security_event, audit_event`,
  );
  await ensureGarageConfig(pool.query.bind(pool));
  for (const user of [techAdmin, garageAdmin, tech, other]) {
    await pool.query(
      `INSERT INTO app_user (id, email, password_hash, role, status, email_verified_at)
       VALUES ($1, $2, 'not-a-real-hash', $3, 'ACTIVE', now())`,
      [user.id, `${user.id}@test.invalid`, user.role],
    );
    await pool.query('INSERT INTO staff_profile (user_id, full_name) VALUES ($1, $2)', [
      user.id,
      `T52 ${user.role}`,
    ]);
  }
});

/** A bare booking row assigned to a technician (the copied tables have no foreign keys). */
async function book(technicianId, startAt, { status = 'CONFIRMED', day = DAY } = {}) {
  const { rows } = await pool.query(
    `INSERT INTO booking (customer_id, vehicle_id, created_by, service_type_id,
       service_name_snapshot, duration_minutes_snapshot, price_pence_snapshot, deposit_pence,
       balance_pence, registration_snapshot, day, start_at, end_at, bay_number, technician_id,
       status, balance_status)
     VALUES (gen_random_uuid(), gen_random_uuid(), $1, gen_random_uuid(), 'Service', 60, 6000,
       600, 5400, 'T52REG', $2, $3::timestamptz, $3::timestamptz + interval '1 hour', 1, $4, $5,
       $6)
     RETURNING id`,
    [
      garageAdmin.id,
      day,
      startAt,
      technicianId,
      status,
      status === 'COMPLETED' ? 'SETTLED' : 'DEPOSIT_PAID',
    ],
  );
  return rows[0].id;
}

/**
 * Two future bookings for `tech`. The other technician is away for the second one only, so
 * the first can move to them (BR-33) and the second must be flagged (BR-34).
 */
async function twoFutureBookings() {
  const first = await book(tech.id, `${DAY}T08:00Z`);
  const second = await book(tech.id, `${DAY}T09:00Z`);
  await pool.query(
    `INSERT INTO technician_unavailability (technician_id, start_at, end_at, category, created_by)
     VALUES ($1, $2, $3, 'LEAVE', $4)`,
    [other.id, `${DAY}T09:00Z`, `${DAY}T10:00Z`, garageAdmin.id],
  );
  return { first, second };
}

const csrfFrom = (html) => html.match(/name="_csrf"\s+value="([^"]+)"/)?.[1];

async function signedIn(user = techAdmin) {
  const agent = await signInAs(request.agent(app), user);
  const page = await agent.get(HOME).set('Host', STAFF).expect(200);
  const csrf = csrfFrom(page.text);
  return async (path, body = {}) => {
    const response = await agent
      .post(path)
      .set('Host', STAFF)
      .type('form')
      .send({ _csrf: csrf, ...body });
    assert.equal(response.status, 303, `${path} should redirect`);
    return (await agent.get(HOME).set('Host', STAFF).expect(200)).text;
  };
}

async function bookingRow(id) {
  const { rows } = await pool.query('SELECT status, technician_id FROM booking WHERE id = $1', [
    id,
  ]);
  return rows[0];
}

async function auditRows() {
  const { rows } = await pool.query(
    'SELECT action, entity_id, reason, request_id FROM audit_event ORDER BY occurred_at, action',
  );
  return rows;
}

test('US-STF-02 AC2, BR-34: disabling a technician moves or flags every future booking', async () => {
  const { first, second } = await twoFutureBookings();
  const post = await signedIn();

  const page = await post(`${HOME}/${tech.id}/disable`);
  assert.match(page, /Account disabled/);
  assert.match(
    page,
    /moved to another technician: 1\. Flagged for the garage admin to reassign: 1\./,
  );

  // BR-33: same bay and time, a free technician; BR-34: no one free, so flagged (TR-04)
  assert.deepEqual(await bookingRow(first), { status: 'CONFIRMED', technician_id: other.id });
  assert.equal((await bookingRow(second)).status, 'REASSIGNMENT_REQUIRED');

  // BR-44: the account change and both booking changes are audited under one request ID
  const audits = await auditRows();
  assert.deepEqual(audits.map((a) => a.action).sort(), [
    'BOOKING_FLAGGED',
    'BOOKING_TECHNICIAN_MOVED',
    'STAFF_DISABLED',
  ]);
  for (const a of audits.filter((row) => row.action.startsWith('BOOKING_'))) {
    assert.equal(a.reason, 'TECHNICIAN_DISABLED');
  }
  const ids = new Set(audits.map((a) => a.request_id));
  assert.equal(ids.size, 1);
  assert.match([...ids][0], UUID);
});

test('US-STF-03 AC2, BR-34: moving a technician to another role moves or flags their bookings', async () => {
  const { first, second } = await twoFutureBookings();
  const post = await signedIn();

  const page = await post(`${HOME}/${tech.id}/role`, { role: 'GARAGE_ADMIN' });
  assert.match(page, /Role changed/);
  assert.match(
    page,
    /moved to another technician: 1\. Flagged for the garage admin to reassign: 1\./,
  );
  assert.equal((await bookingRow(first)).technician_id, other.id);
  assert.equal((await bookingRow(second)).status, 'REASSIGNMENT_REQUIRED');
});

test('BR-34: past and finished bookings are left alone', async () => {
  const past = await book(tech.id, '2001-01-01T09:00Z', { day: '2001-01-01' });
  const done = await book(tech.id, `${DAY}T10:00Z`, { status: 'COMPLETED' });
  const post = await signedIn();

  const page = await post(`${HOME}/${tech.id}/disable`);
  assert.match(page, /They had no future bookings\./);
  assert.deepEqual(await bookingRow(past), { status: 'CONFIRMED', technician_id: tech.id });
  assert.deepEqual(await bookingRow(done), { status: 'COMPLETED', technician_id: tech.id });
});

test('BR-34: another technician’s bookings are not touched', async () => {
  const theirs = await book(other.id, `${DAY}T08:00Z`);
  const post = await signedIn();
  await post(`${HOME}/${tech.id}/disable`);
  assert.deepEqual(await bookingRow(theirs), { status: 'CONFIRMED', technician_id: other.id });
});

test('BR-34 applies only to technicians: other changes do not look at bookings', async () => {
  const booking = await book(tech.id, `${DAY}T08:00Z`);
  const post = await signedIn();

  // A garage admin disabled, and a role change into technician, are not BR-34
  assert.doesNotMatch(await post(`${HOME}/${garageAdmin.id}/disable`), /future bookings/);
  await post(`${HOME}/${garageAdmin.id}/enable`);
  assert.doesNotMatch(
    await post(`${HOME}/${garageAdmin.id}/role`, { role: 'TECHNICIAN' }),
    /future bookings/,
  );
  // Re-enabling a technician does not move anything either
  assert.deepEqual(await bookingRow(booking), { status: 'CONFIRMED', technician_id: tech.id });
  const { rows } = await pool.query("SELECT 1 FROM audit_event WHERE action LIKE 'BOOKING_%'");
  assert.equal(rows.length, 0);
});

test('F/C-3: if reassignment fails, the account stays disabled and W-39 says to check', async (t) => {
  await twoFutureBookings();
  const log = t.mock.method(console, 'error', () => {});
  // Make the flag step fail: the moved booking stays moved, the second cannot be flagged
  await pool.query(
    "ALTER TABLE booking ADD CONSTRAINT t52_no_flag CHECK (status <> 'REASSIGNMENT_REQUIRED')",
  );
  try {
    const post = await signedIn();
    const page = await post(`${HOME}/${tech.id}/disable`);
    assert.match(page, /Account disabled/);
    assert.match(page, /could not all be checked/);
  } finally {
    await pool.query('ALTER TABLE booking DROP CONSTRAINT t52_no_flag');
  }
  const { rows } = await pool.query('SELECT status FROM app_user WHERE id = $1', [tech.id]);
  assert.equal(rows[0].status, 'DISABLED');

  // Only safe metadata is logged: no booking data, messages or stacks
  const logged = log.mock.calls.map((call) => call.arguments[0]);
  const entry = logged.find((e) => e?.event === 'staff.reassignment_unverified');
  assert.ok(entry);
  assert.deepEqual(Object.keys(entry).sort(), ['errorCode', 'errorType', 'event', 'requestId']);
});
