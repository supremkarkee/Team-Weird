import assert from 'node:assert/strict';
import { after, beforeEach, test } from 'node:test';
import { randomUUID } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import request from 'supertest';
import { signInAs } from '../../../../tests/helpers/sign-in-as.js';
import { ensureGarageConfig } from '../../../../tests/helpers/garage-config.js';
import { createOwnSchema } from '../../bookings/tests/helpers/own-schema.js';
import { unavailabilitySchema } from '../unavailability-validation.js';

const own = await createOwnSchema('t44', [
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
const { saveUnavailability } = await import('../unavailability-service.js');
const { listUnavailability } = await import('../service.js');
const app = createApp();
const admin = { id: randomUUID(), role: 'GARAGE_ADMIN' };
const tech = { id: randomUUID(), role: 'TECHNICIAN' };
const other = { id: randomUUID(), role: 'TECHNICIAN' };
const path = '/settings/unavailability';
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const host = new URL(process.env.STAFF_BASE_URL).host;
const input = {
  technicianId: tech.id,
  startAt: '2099-07-06T09:00',
  endAt: '2099-07-06T11:00',
  category: 'LEAVE',
};

after(async () => {
  await pool.end();
  await own.drop();
});
beforeEach(async () => {
  await pool.query(
    'TRUNCATE app_user,staff_profile,session,booking,technician_unavailability,audit_event,calendar_day,garage_config',
  );
  await ensureGarageConfig(pool.query.bind(pool));
  for (const user of [admin, tech, other]) {
    await pool.query(
      "INSERT INTO app_user(id,email,role,status,email_verified_at) VALUES($1,$2,$3,'ACTIVE',now())",
      [user.id, user.id + '@test.invalid', user.role],
    );
    await pool.query('INSERT INTO staff_profile(user_id,full_name) VALUES($1,$2)', [
      user.id,
      user.role,
    ]);
  }
});

async function session(user = admin) {
  const agent = await signInAs(request.agent(app), user);
  const get = () => agent.get(path).set('Host', host);
  const page = await agent
    .get(user === admin ? path : '/change-password')
    .set('Host', host)
    .expect(200);
  const token = page.text.match(/name="_csrf"\s+value="([^"]+)"/)[1];
  return {
    get,
    post: (changes = {}) =>
      agent
        .post(path)
        .set('Host', host)
        .type('form')
        .send({ ...input, _csrf: token, ...changes }),
  };
}

async function count() {
  return (await pool.query('SELECT * FROM technician_unavailability')).rowCount;
}

test('US-BK-11 AC1: a window within the allocation horizon locks the affected London day', async () => {
  const { rows } = await pool.query(
    "SELECT to_char((now() AT TIME ZONE 'Europe/London')::date + 1, 'YYYY-MM-DD') AS day",
  );
  const { day } = rows[0];
  const client = await session();
  await client.post({ startAt: day + 'T09:00', endAt: day + 'T11:00' }).expect(303);
  assert.equal(
    (await pool.query('SELECT day FROM calendar_day WHERE day = $1', [day])).rowCount,
    1,
  );
  assert.equal(await count(), 1);
});

test('US-BK-11 AC1: London times, categories only and no supplied actor or notes', async () => {
  const client = await session();
  await client
    .post({ category: 'TRAINING', createdBy: other.id, reason: 'ignored' })
    .expect(303)
    .expect('Location', path);
  await client.get().expect(/Bookings moved: 0. Flagged for reassignment: 0/);
  const {
    rows: [row],
  } = await pool.query('SELECT * FROM technician_unavailability');
  assert.equal(row.created_by, admin.id);
  assert.equal(row.category, 'TRAINING');
  assert.equal(row.start_at.toISOString(), '2099-07-06T08:00:00.000Z');
  assert.equal(
    (await listUnavailability(row.start_at.toISOString(), row.end_at.toISOString())).length,
    1,
  );
  const {
    rows: [audit],
  } = await pool.query('SELECT * FROM audit_event');
  assert.equal(audit.action, 'UNAVAILABILITY_RECORDED');
  assert.equal(audit.entity_id, row.id);
  assert.ok(!('reason' in audit.details));
  // BR-44: the request's own ID, so the audit trail can be followed.
  assert.match(audit.request_id, UUID);
});

test('US-BK-11 AC1: W-35 waits for the calendar lock before saving', async () => {
  const client = await session();
  const db = await pool.connect();
  let pending;
  let status;
  try {
    const {
      rows: [{ day }],
    } = await db.query(
      "INSERT INTO calendar_day(day) VALUES ((now() AT TIME ZONE 'Europe/London')::date + 1) RETURNING to_char(day, 'YYYY-MM-DD') AS day",
    );
    await db.query('BEGIN');
    await db.query('SELECT day FROM calendar_day WHERE day = $1 FOR UPDATE', [day]);
    pending = client
      .post({ startAt: day + 'T09:00', endAt: day + 'T11:00' })
      .then((res) => res.status);
    // Observe from another connection, not the lock holder's transaction snapshot.
    const deadline = Date.now() + 10000;
    while (true) {
      const blocked = await pool.query(
        'SELECT pid FROM pg_stat_activity WHERE $1 = ANY(pg_blocking_pids(pid))',
        [db.processID],
      );
      if (blocked.rowCount) break;
      assert.ok(Date.now() < deadline, 'W-35 did not wait for the calendar lock');
      await delay(25);
    }
    assert.equal(await count(), 0);
  } finally {
    await db.query('ROLLBACK');
    db.release();
    status = await pending;
  }
  assert.equal(status, 303);
  assert.equal(await count(), 1);
});

async function prepareTwoBookings() {
  await pool.query(
    `INSERT INTO booking(customer_id,vehicle_id,created_by,service_type_id,service_name_snapshot,duration_minutes_snapshot,price_pence_snapshot,deposit_pence,balance_pence,registration_snapshot,day,start_at,end_at,bay_number,technician_id,status,balance_status)
 SELECT gen_random_uuid(),gen_random_uuid(),$1,gen_random_uuid(),'Service',60,6000,600,5400,'TEST','2099-07-06',t,t+interval '1 hour',1,$2,'CONFIRMED','DEPOSIT_PAID'
 FROM generate_series('2099-07-06 08:00Z'::timestamptz,'2099-07-06 09:00Z',interval '1 hour') t`,
    [admin.id, tech.id],
  );
  await pool.query(
    `INSERT INTO technician_unavailability(technician_id,start_at,end_at,category,created_by)
 VALUES($1,'2099-07-06 09:00Z','2099-07-06 10:00Z','LEAVE',$2)`,
    [other.id, admin.id],
  );
}

test('US-BK-11 AC2: real T-94 moves the first booking and flags the second after commit', async () => {
  await prepareTwoBookings();
  const client = await session();
  await client.post({ category: 'OTHER' }).expect(303);
  await client.get().expect(/Bookings moved: 1. Flagged for reassignment: 1/);
  const { rows } = await pool.query('SELECT status,technician_id FROM booking ORDER BY start_at');
  assert.equal(rows[0].technician_id, other.id);
  assert.equal(rows[0].status, 'CONFIRMED');
  assert.equal(rows[1].status, 'REASSIGNMENT_REQUIRED');
  // BR-44: the absence and both booking changes carry the same request ID.
  const audits = await pool.query('SELECT action, request_id FROM audit_event ORDER BY action');
  assert.deepEqual(
    audits.rows.map((row) => row.action),
    ['BOOKING_FLAGGED', 'BOOKING_TECHNICIAN_MOVED', 'UNAVAILABILITY_RECORDED'],
  );
  const ids = new Set(audits.rows.map((row) => row.request_id));
  assert.equal(ids.size, 1);
  assert.match([...ids][0], UUID);
});

test('US-BK-11 AC2: a failed second reassignment preserves the first and logs only safe metadata', async (t) => {
  await prepareTwoBookings();
  const client = await session();
  const log = t.mock.method(console, 'error', () => {});
  await pool.query(
    "ALTER TABLE audit_event ADD CONSTRAINT fail_second CHECK (action <> 'BOOKING_FLAGGED')",
  );
  try {
    await client.post({ category: 'OTHER' }).expect(303);
    const page = await client.get().expect(200);
    assert.match(page.text, /Booking reassignment could not be verified/);
    assert.doesNotMatch(page.text, /Bookings moved:|fail_second/);
    assert.equal(log.mock.callCount(), 1);
    const args = log.mock.calls[0].arguments;
    const { requestId } = args[0];
    assert.match(requestId, UUID);
    // Safe metadata only: the error's class and database code (the check constraint),
    // never its message.
    assert.deepEqual(args, [
      {
        event: 'garage.reassignment_unverified',
        requestId,
        errorType: 'DatabaseError',
        errorName: 'error',
        errorCode: '23514',
      },
    ]);
    assert.doesNotMatch(JSON.stringify(args), /fail_second/);
    assert.equal(await count(), 2);
    const { rows } = await pool.query(
      'SELECT technician_id, status FROM booking ORDER BY start_at',
    );
    assert.deepEqual(rows, [
      { technician_id: other.id, status: 'CONFIRMED' },
      { technician_id: tech.id, status: 'CONFIRMED' },
    ]);
    const audit = await pool.query('SELECT action, request_id FROM audit_event ORDER BY action');
    assert.deepEqual(
      audit.rows.map((row) => row.request_id),
      [requestId, requestId],
    );
    assert.deepEqual(
      audit.rows.map((row) => row.action),
      ['BOOKING_TECHNICIAN_MOVED', 'UNAVAILABILITY_RECORDED'],
    );
  } finally {
    await pool.query('ALTER TABLE audit_event DROP CONSTRAINT fail_second');
  }
});

test('US-BK-11 [Sec]: untrusted exception metadata cannot enter the reassignment log', async (t) => {
  const requestId = randomUUID();
  // The save uses a transaction client. Fail the first standalone T-94 read.
  t.mock.method(
    pool,
    'query',
    async () => {
      throw Object.assign(new Error('private diagnostic'), {
        name: 'untrusted\nname',
        code: 'private code',
      });
    },
    { times: 1 },
  );
  const result = await saveUnavailability(unavailabilitySchema.parse(input), admin, { requestId });
  assert.deepEqual(result, { unverified: true, cause: { errorName: 'UnknownError' } });
  assert.equal(await count(), 1);
});

test('BR-32: invalid dates, category, technician and expired windows are rejected', async () => {
  const client = await session();
  for (const change of [
    { category: 'SICK' },
    { category: '' },
    { technicianId: 'bad' },
    { technicianId: admin.id },
    { startAt: '2099-02-30T12:00' },
    { startAt: input.endAt },
    { endAt: input.startAt },
    { startAt: '2020-01-01T12:00', endAt: '2020-01-02T12:00' },
    { endAt: '2099-07-06T08:00' },
  ]) {
    await client
      .post(change)
      .expect(400)
      .expect(/There is a problem/);
  }
  for (const startAt of ['2030-03-31T01:30', '2030-10-27T01:30'])
    assert.equal(unavailabilitySchema.safeParse({ ...input, startAt }).success, false);
  assert.equal(await count(), 0);
});

test('US-BK-11 [Sec]: require garage admin and valid CSRF', async () => {
  const client = await session(tech);
  await client.get().expect(403);
  await client.post().expect(403);
  await assert.rejects(saveUnavailability(input, tech), { name: 'ForbiddenError' });
  await (await session()).post({ _csrf: undefined }).expect(403);
  assert.equal(await count(), 0);
});

test('US-BK-11: audit failure rolls back; T-94 failure leaves the saved window and warns', async () => {
  const client = await session();
  await pool.query('ALTER TABLE audit_event RENAME TO unavailable_audit');
  try {
    await client.post().expect(500);
    assert.equal(await count(), 0);
  } finally {
    await pool.query('ALTER TABLE unavailable_audit RENAME TO audit_event');
  }
  await pool.query('ALTER TABLE booking RENAME TO unavailable_booking');
  try {
    await client.post().expect(303);
    await client.get().expect(/Unavailability saved. Booking reassignment could not be verified/);
    assert.equal(await count(), 1);
  } finally {
    await pool.query('ALTER TABLE unavailable_booking RENAME TO booking');
  }
});
