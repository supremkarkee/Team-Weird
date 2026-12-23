import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { after, beforeEach, test } from 'node:test';
import request from 'supertest';
import { createOwnSchema } from '../../bookings/tests/helpers/own-schema.js';
import { signInAs } from '../../../../tests/helpers/sign-in-as.js';
import { ensureGarageConfig } from '../../../../tests/helpers/garage-config.js';

const own = await createOwnSchema('t45_dashboard', [
  'app_user',
  'session',
  'security_event',
  'booking',
  'payment_transaction',
  'garage_config',
]);
const { pool } = await import('../../../shared/db.js');
const { createApp } = await import('../../../app.js');
const { getDashboard } = await import('../service.js');
const app = createApp();
const staff = new URL(process.env.STAFF_BASE_URL).host;
const customer = new URL(process.env.APP_BASE_URL).host;

after(async () => {
  await pool.end();
  await own.drop();
});

beforeEach(async () => {
  assert.equal(
    (await pool.query("SELECT current_setting('search_path') AS path")).rows[0].path,
    own.schema,
  );
  await pool.query('TRUNCATE app_user, session, security_event, booking, payment_transaction');
  await ensureGarageConfig(pool.query.bind(pool));
});

async function signedIn(role = 'GARAGE_ADMIN') {
  const user = { id: randomUUID(), role };
  await pool.query(
    "INSERT INTO app_user(id,email,role,status,email_verified_at) VALUES ($1,$2,$3,'ACTIVE',now())",
    [user.id, user.id + '@test.invalid', role],
  );
  return signInAs(request.agent(app), user);
}

async function booking(
  offset,
  hour,
  registration,
  service,
  status = 'CONFIRMED',
  balance = 'DEPOSIT_PAID',
) {
  const { rows } = await pool.query(
    `
    WITH slot AS (
      SELECT (now() AT TIME ZONE 'Europe/London')::date + $1::int AS day
    ), times AS (
      SELECT day, (day + make_time($2,0,0)) AT TIME ZONE 'Europe/London' AS start_at FROM slot
    )
    INSERT INTO booking (customer_id, vehicle_id, created_by, service_type_id,
      service_name_snapshot, duration_minutes_snapshot, price_pence_snapshot, deposit_pence,
      balance_pence, registration_snapshot, day, start_at, end_at, bay_number, technician_id,
      status, balance_status)
    SELECT $3, gen_random_uuid(), $3, gen_random_uuid(), $4, 60, 6000, 600, 5400, $5,
      day, start_at, start_at + interval '1 hour', 1, gen_random_uuid(), $6, $7 FROM times
    RETURNING id, technician_id`,
    [offset, hour, randomUUID(), service, registration, status, balance],
  );
  return rows[0];
}

async function busyDay() {
  // Insert out of order. A later flag today must not jump ahead in the schedule.
  await booking(1, 9, 'EX45 FUT', 'Interim service', 'REASSIGNMENT_REQUIRED');
  await booking(0, 14, 'EX45 NOW', 'Brake inspection', 'REASSIGNMENT_REQUIRED');
  await booking(0, 11, 'EX45 MID', 'Oil change');
  const first = await booking(0, 9, 'EX45 AM', 'Full service');
  const past = await booking(-1, 10, 'EX45 OLD', 'Private history', 'COMPLETED', 'OUTSTANDING');
  await booking(-1, 12, 'EX45 DUE', 'Private history', 'COMPLETED', 'OUTSTANDING');
  const deposit = randomUUID();
  await pool.query(
    `
    INSERT INTO payment_transaction(id, booking_id, type, status, amount_pence,
      idempotency_key, gateway_tx_ref, gateway_payment_token_encrypted, completed_at)
    VALUES ($1,$2,'DEPOSIT','SUCCEEDED',600,$3,'private-gateway','private-token',now())`,
    [deposit, past.id, randomUUID()],
  );
  await pool.query(
    `
    INSERT INTO payment_transaction(booking_id, type, status, amount_pence, idempotency_key,
      refunds_transaction_id, reason, last_error_code, completed_at)
    VALUES ($1,'DEPOSIT_REFUND','FAILED',600,$2,$3,'private-reason','private-code',now())`,
    [past.id, randomUUID(), deposit],
  );
  return first;
}

test('W-28: empty queues and zero money counts are explicit', async () => {
  const admin = await signedIn();
  const { text } = await admin
    .get('/')
    .set('Host', staff)
    .expect(200)
    .expect('Cache-Control', /no-store/);
  assert.match(text, /No bookings need reassignment/);
  assert.match(text, /No bookings scheduled today/);
  assert.match(text, /Outstanding balances<\/dt><dd>0<\/dd>/);
  assert.match(text, /Failed refunds<\/dt><dd>0<\/dd>/);
  assert.match(text, /action="\/logout"/);
  assert.match(text, /name="_csrf"/);
});

test('US-BK-12 BR-36: flags first across days, London schedule in time order and T-96 counts only', async () => {
  const first = await busyDay();
  const admin = await signedIn();
  const { text } = await admin
    .get('/?fromDay=2000-01-01&status=EXPIRED')
    .set('Host', staff)
    .expect(200);
  const [flags, schedule] = text.split('id="schedule-title"');
  assert.match(flags, /Flagged bookings[\s\S]*EX45 NOW[\s\S]*EX45 FUT/);
  assert.doesNotMatch(flags, /EX45 AM|EX45 MID/);
  assert.match(schedule, /09:00–10:00[\s\S]*EX45 AM[\s\S]*EX45 MID[\s\S]*EX45 NOW/);
  assert.doesNotMatch(schedule, /EX45 FUT/);
  assert.match(text, /Outstanding balances<\/dt><dd>2<\/dd>/);
  assert.match(text, /Failed refunds<\/dt><dd>1<\/dd>/);
  assert.doesNotMatch(text, /EX45 OLD|EX45 DUE|Private history|private-|@test.invalid/);
  assert.ok(!text.includes(first.id) && !text.includes(first.technician_id));
});

test('W-28 BR-45: London midnight follows BST in summer and GMT in winter', async () => {
  const { todayInLondon } = await import('../repository.js');
  const db = await pool.connect();
  try {
    await db.query('BEGIN');
    // Freeze only this transaction's clock in the disposable test schema.
    await db.query("SELECT set_config('search_path', $1, true)", [own.schema + ', pg_catalog']);
    await db.query("SET LOCAL TIME ZONE 'America/New_York'");
    await db.query(`CREATE FUNCTION now() RETURNS timestamptz LANGUAGE SQL AS
      $$ SELECT current_setting('test.instant')::timestamptz $$`);
    for (const [instant, day] of [
      ['2026-07-01T22:59:59Z', '2026-07-01'],
      ['2026-07-01T23:00:00Z', '2026-07-02'],
      ['2026-12-31T23:59:59Z', '2026-12-31'],
      ['2027-01-01T00:00:00Z', '2027-01-01'],
    ]) {
      await db.query("SELECT set_config('test.instant', $1, true)", [instant]);
      assert.equal(await todayInLondon(db), day);
    }
  } finally {
    await db.query('ROLLBACK');
    db.release();
  }
});

test('W-28 [Sec]: escape booking snapshots in both tables', async () => {
  await booking(0, 10, 'TEST123', '<script>alert(1)</script>', 'REASSIGNMENT_REQUIRED');
  const admin = await signedIn();
  const { text } = await admin.get('/').set('Host', staff).expect(200);
  assert.equal(text.match(/&lt;script&gt;/g)?.length, 2);
  assert.doesNotMatch(text, /<script>alert/);
});

test('W-28 [Sec]: guests, other roles and the customer portal retain their own home', async () => {
  await busyDay();
  const hidden = /Garage admin dashboard|EX45 NOW|Outstanding balances/;
  const guest = await request(app).get('/?role=GARAGE_ADMIN').set('Host', staff).expect(200);
  assert.match(guest.text, /Sign in/);
  assert.doesNotMatch(guest.text, hidden);
  for (const role of ['TECHNICIAN', 'TECH_ADMIN', 'SUPER_ADMIN', 'CUSTOMER']) {
    const agent = await signedIn(role);
    const { text } = await agent
      .get('/?role=GARAGE_ADMIN')
      .set('Host', role === 'CUSTOMER' ? customer : staff)
      .expect(200);
    assert.doesNotMatch(text, hidden);
    if (role !== 'CUSTOMER') assert.match(text, /You are signed in/);
    await assert.rejects(getDashboard({ id: randomUUID(), role }, pool), {
      name: 'ForbiddenError',
    });
  }
  const admin = await signedIn();
  const copied = await admin.get('/').set('Host', customer).expect(403);
  assert.doesNotMatch(copied.text, hidden);
});

test('W-28: a rejected listing gives a generic error, not misleading zero counts', async (t) => {
  const admin = await signedIn();
  t.mock.method(console, 'error', () => {});
  await pool.query('ALTER TABLE payment_transaction RENAME TO unavailable_payments');
  try {
    const { text } = await admin.get('/').set('Host', staff).expect(500);
    assert.doesNotMatch(
      text,
      /payment_transaction|unavailable_payments|Outstanding balances|No bookings/,
    );
  } finally {
    await pool.query('ALTER TABLE unavailable_payments RENAME TO payment_transaction');
  }
});
