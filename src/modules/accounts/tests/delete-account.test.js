// T-50.3: US-ACC-03 (W-21), BR-41, against ERD §1, §2, §5 and §7, through the real app on
// a schema of the test's own on garage_test. Booking and payment rows are bare synthetic
// rows, as in payments/tests/purge-tokens.test.js (the copied tables have no foreign keys).
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { after, before, beforeEach, test } from 'node:test';
import { hash, argon2id } from 'argon2';
import request from 'supertest';
import { signInAs } from '../../../../tests/helpers/sign-in-as.js';
import { createOwnSchema } from '../../bookings/tests/helpers/own-schema.js';

process.env.NODE_ENV = 'development'; // plain-HTTP cookies for supertest
const own = await createOwnSchema('t50', [
  'app_user',
  'customer_profile',
  'staff_profile',
  'vehicle',
  'booking',
  'payment_transaction',
  'session',
  'security_event',
  'audit_event',
  'email_token',
]);
const { pool } = await import('../../../shared/db.js');
const { createApp } = await import('../../../app.js');

const APP = new URL(process.env.APP_BASE_URL).host;
const STAFF = new URL(process.env.STAFF_BASE_URL).host;
const PATH = '/profile/delete';
const CURRENT_PASSWORD = 'the-right-long-passphrase';
const WRONG_PASSWORD = 'not-the-right-passphrase';
const FAKE_CARD = 'synthetic-encrypted-card';

const app = createApp();
let passwordHash;
let customer;
let other;

before(async () => {
  passwordHash = await hash(CURRENT_PASSWORD, { type: argon2id });
});

after(async () => {
  await pool.end();
  await own.drop();
});

beforeEach(async () => {
  await pool.query(
    `TRUNCATE app_user, customer_profile, staff_profile, vehicle, booking, payment_transaction,
       session, security_event, audit_event, email_token`,
  );
  customer = await addCustomer('t50-me@test.invalid');
  other = await addCustomer('t50-other@test.invalid');
});

async function addCustomer(email) {
  const id = randomUUID();
  await pool.query(
    `INSERT INTO app_user (id, email, password_hash, role, status, email_verified_at)
     VALUES ($1, $2, $3, 'CUSTOMER', 'ACTIVE', now())`,
    [id, email, passwordHash],
  );
  await pool.query(
    `INSERT INTO customer_profile (user_id, full_name, phone_number, billing_address)
     VALUES ($1, 'Test Customer', '+447700900123', '1 Test Street, Reading')`,
    [id],
  );
  const vehicleId = randomUUID();
  await pool.query(
    `INSERT INTO vehicle (id, owner_id, registration_number, make, model, manufacture_year,
       fuel_type, vin)
     VALUES ($1, $2, 'T50ABC', 'Fictional', 'Model', 2020, 'PETROL', 'ABCDEFGHJKLMNPRST')`,
    [vehicleId, id],
  );
  return { id, email, role: 'CUSTOMER', vehicleId };
}

/** A bare booking row for the customer; status and balance decide BR-41. */
async function addBooking(owner, { status = 'COMPLETED', balanceStatus = 'SETTLED' } = {}) {
  const id = randomUUID();
  await pool.query(
    `INSERT INTO booking (id, created_by, customer_id, vehicle_id, registration_snapshot,
       service_type_id, service_name_snapshot, duration_minutes_snapshot, price_pence_snapshot,
       deposit_pence, balance_pence, day, start_at, end_at, bay_number, technician_id, status,
       balance_status, expires_at)
     VALUES ($1, $2, $2, $3, 'T50ABC', $4, 'Synthetic service', 60, 10000, 1000, 9000,
       '2099-01-05', '2099-01-05T09:00:00Z', '2099-01-05T10:00:00Z', 1, $5, $6, $7,
       CASE WHEN $6 = 'PENDING_PAYMENT' THEN now() + interval '5 minutes' END)`,
    [id, owner.id, owner.vehicleId, randomUUID(), randomUUID(), status, balanceStatus],
  );
  return id;
}

/** A DEPOSIT row holding a (synthetic) stored card token. */
async function addDeposit(bookingId) {
  const id = randomUUID();
  await pool.query(
    `INSERT INTO payment_transaction (id, booking_id, type, status, amount_pence,
       idempotency_key, gateway_tx_ref, gateway_payment_token_encrypted)
     VALUES ($1, $2, 'DEPOSIT', 'SUCCEEDED', 1000, $3, $4, $5)`,
    [id, bookingId, `synthetic:${id}`, `synthetic-ref:${id}`, FAKE_CARD],
  );
  return id;
}

const csrfFrom = (html) => html.match(/name="_csrf"\s+value="([^"]+)"/)?.[1];

async function signedIn(user = customer) {
  const agent = await signInAs(request.agent(app), user);
  const page = await agent.get(PATH).set('Host', APP).expect(200);
  return {
    agent,
    page,
    remove: (body) =>
      agent
        .post(PATH)
        .set('Host', APP)
        .type('form')
        .send({ _csrf: csrfFrom(page.text), ...body }),
  };
}

async function userRow(id) {
  const { rows } = await pool.query(
    `SELECT u.email, u.status, u.password_hash, p.full_name, p.phone_number,
            p.billing_address, p.anonymised_at
     FROM app_user u JOIN customer_profile p ON p.user_id = u.id WHERE u.id = $1`,
    [id],
  );
  return rows[0];
}

async function liveSessions(id) {
  const { rows } = await pool.query(
    'SELECT count(*)::int AS n FROM session WHERE user_id = $1 AND revoked_at IS NULL',
    [id],
  );
  return rows[0].n;
}

async function events(eventType, userId) {
  const { rows } = await pool.query(
    'SELECT portal FROM security_event WHERE event_type = $1 AND user_id = $2',
    [eventType, userId],
  );
  return rows;
}

async function assertUnchanged(user) {
  const row = await userRow(user.id);
  assert.equal(row.status, 'ACTIVE');
  assert.equal(row.email, user.email);
  assert.equal(row.full_name, 'Test Customer');
  assert.equal(row.anonymised_at, null);
  const { rows } = await pool.query('SELECT archived_at, vin FROM vehicle WHERE owner_id = $1', [
    user.id,
  ]);
  assert.equal(rows[0].archived_at, null);
  assert.notEqual(rows[0].vin, null);
}

// ---------------------------------------------------------------- W-21

test('W-21: the page says what is deleted, what is kept, and asks for the password', async () => {
  const { page } = await signedIn();
  assert.match(page.text, /What will be deleted/);
  assert.match(page.text, /What the garage keeps/);
  assert.match(page.text, /This cannot be undone/);
  assert.match(page.text, /name="password"/);
});

test('W-18: the profile page links to Delete my account', async () => {
  const { agent } = await signedIn();
  const profile = await agent.get('/profile').set('Host', APP).expect(200);
  assert.match(profile.text, /href="\/profile\/delete"/);
});

test('NFR-SEC-01 [Sec]: not on the staff portal; signed out you are sent to sign in', async () => {
  await request(app).get(PATH).set('Host', STAFF).expect(404);
  const signedOut = await request(app).get(PATH).set('Host', APP);
  assert.equal(signedOut.status, 302);
  assert.match(signedOut.headers.location, /^\/login\?next=/);
});

// ---------------------------------------------------------------- AC1, BR-41

test('US-ACC-03 AC1, BR-41: an active booking blocks deletion and says why', async () => {
  await addBooking(customer, { status: 'CONFIRMED', balanceStatus: 'DEPOSIT_PAID' });
  const client = await signedIn();
  assert.match(client.page.text, /still active/);
  assert.doesNotMatch(client.page.text, /name="password"/, 'no form while blocked');

  const response = await client.remove({ password: CURRENT_PASSWORD });
  assert.equal(response.status, 409);
  assert.match(response.text, /still active/);
  await assertUnchanged(customer);
});

test('US-ACC-03 AC1, BR-04: a live checkout hold blocks deletion too', async () => {
  await addBooking(customer, { status: 'PENDING_PAYMENT', balanceStatus: 'AWAITING_DEPOSIT' });
  const client = await signedIn();
  assert.equal((await client.remove({ password: CURRENT_PASSWORD })).status, 409);
  await assertUnchanged(customer);
});

test('US-ACC-03 AC1, BR-41: a balance owed blocks deletion and says why', async () => {
  await addBooking(customer, { status: 'COMPLETED', balanceStatus: 'OUTSTANDING' });
  const client = await signedIn();
  assert.match(client.page.text, /balance to pay/);
  const response = await client.remove({ password: CURRENT_PASSWORD });
  assert.equal(response.status, 409);
  assert.match(response.text, /balance to pay/);
  await assertUnchanged(customer);
});

// ---------------------------------------------------------------- AC4

test('US-ACC-03 AC4 [Sec]: a wrong password changes nothing and is logged', async () => {
  const client = await signedIn();
  const response = await client.remove({ password: WRONG_PASSWORD });
  assert.equal(response.status, 400);
  assert.match(response.text, /Your password is incorrect/);
  await assertUnchanged(customer);
  assert.equal(await liveSessions(customer.id), 1);
  assert.deepEqual(await events('REAUTH_FAILED', customer.id), [{ portal: 'APP' }]);
});

test('US-ACC-03 AC4 [Sec]: no password at all changes nothing', async () => {
  const client = await signedIn();
  const response = await client.remove({});
  assert.equal(response.status, 400);
  assert.match(response.text, /Enter your password/);
  await assertUnchanged(customer);
});

test('NFR-SEC-03 [Sec]: deleting without the CSRF token is refused', async () => {
  const client = await signedIn();
  const response = await client.agent
    .post(PATH)
    .set('Host', APP)
    .type('form')
    .send({ password: CURRENT_PASSWORD });
  assert.equal(response.status, 403);
  await assertUnchanged(customer);
});

// ---------------------------------------------------------------- AC2, AC3

test('US-ACC-03 AC2, AC3: deletion anonymises the account and keeps the history', async () => {
  const pastBooking = await addBooking(customer, { status: 'COMPLETED', balanceStatus: 'SETTLED' });
  const deposit = await addDeposit(pastBooking);
  const otherBooking = await addBooking(other, { status: 'COMPLETED', balanceStatus: 'SETTLED' });
  const otherDeposit = await addDeposit(otherBooking);
  // A vehicle archived earlier is cleared too
  await pool.query(
    `INSERT INTO vehicle (owner_id, registration_number, make, model, manufacture_year,
       fuel_type, archived_at)
     VALUES ($1, 'T50OLD', 'Fictional', 'Old', 2010, 'DIESEL', now())`,
    [customer.id],
  );
  // An open email link (a pending email change) is cancelled and its address forgotten
  await pool.query(
    `INSERT INTO email_token (user_id, purpose, token_hash, expires_at, pending_email)
     VALUES ($1, 'EMAIL_CHANGE', $2, now() + interval '1 day', 't50-new@test.invalid')`,
    [customer.id, randomUUID()],
  );
  const otherDevice = await signInAs(request.agent(app), customer);
  const client = await signedIn();
  assert.equal(await liveSessions(customer.id), 2);

  const response = await client.remove({ password: CURRENT_PASSWORD });
  assert.equal(response.status, 303);
  assert.equal(response.headers.location, '/account-deleted');
  const done = await client.agent.get('/account-deleted').set('Host', APP).expect(200);
  assert.match(done.text, /Your account has been deleted/);

  // Profile overwritten, status DELETED, email and password gone (AC2, ERD §1, §2)
  const row = await userRow(customer.id);
  assert.equal(row.status, 'DELETED');
  assert.equal(row.email, `deleted-${customer.id}@deleted.invalid`);
  assert.equal(row.password_hash, null);
  assert.equal(row.full_name, 'Deleted customer');
  assert.equal(row.phone_number, '');
  assert.equal(row.billing_address, null);
  assert.notEqual(row.anonymised_at, null);

  // Vehicles archived, VIN and registration cleared (AC2)
  const { rows: cars } = await pool.query(
    'SELECT archived_at, registration_number, vin FROM vehicle WHERE owner_id = $1',
    [customer.id],
  );
  assert.equal(cars.length, 2);
  for (const car of cars) {
    assert.notEqual(car.archived_at, null);
    assert.equal(car.registration_number, null);
    assert.equal(car.vin, null);
  }

  // Payment token purged; the booking and transaction stay, with their snapshot (AC2, AC3)
  const { rows: tx } = await pool.query(
    'SELECT id, gateway_payment_token_encrypted AS token FROM payment_transaction WHERE id = ANY($1)',
    [[deposit, otherDeposit]],
  );
  assert.equal(tx.find((t) => t.id === deposit).token, null);
  assert.equal(tx.find((t) => t.id === otherDeposit).token, FAKE_CARD);
  const { rows: kept } = await pool.query(
    'SELECT status, registration_snapshot FROM booking WHERE id = $1',
    [pastBooking],
  );
  assert.deepEqual(kept[0], { status: 'COMPLETED', registration_snapshot: 'T50ABC' });

  // Every session ended, on every device (AC2); logged as SESSION_REVOKED
  assert.equal(await liveSessions(customer.id), 0);
  assert.deepEqual(await events('SESSION_REVOKED', customer.id), [{ portal: 'APP' }]);
  const elsewhere = await otherDevice.get('/profile').set('Host', APP);
  assert.equal(elsewhere.status, 302, 'the other device is signed out');

  // Open email links cancelled; the pending new address forgotten
  const { rows: links } = await pool.query(
    'SELECT used_at, pending_email FROM email_token WHERE user_id = $1',
    [customer.id],
  );
  assert.notEqual(links[0].used_at, null);
  assert.equal(links[0].pending_email, null);

  // The other customer is untouched
  await assertUnchanged(other);
});

test('US-ACC-03 AC2: the old email address is free to register again', async () => {
  const client = await signedIn();
  await client.remove({ password: CURRENT_PASSWORD });
  const { rows } = await pool.query('SELECT 1 FROM app_user WHERE email = $1', [customer.email]);
  assert.equal(rows.length, 0);
});

test('US-ACC-03: posting the form again after deletion changes nothing more', async () => {
  const client = await signedIn();
  await client.remove({ password: CURRENT_PASSWORD });
  const again = await client.remove({ password: CURRENT_PASSWORD });
  assert.notEqual(again.headers.location, '/account-deleted', 'the session is gone');
  assert.equal((await userRow(customer.id)).status, 'DELETED');
  assert.equal((await events('SESSION_REVOKED', customer.id)).length, 1);
});
