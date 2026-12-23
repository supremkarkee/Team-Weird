// US-VEH-01 to 03 (Application user stories) against ERD 2, through the real app
// and the real database (DATABASE_URL), signed in with tests/helpers/sign-in-as.js.
// Every vehicle these tests create has a plate starting T14, and is deleted afterwards.
import assert from 'node:assert/strict';
import { after, before, beforeEach, describe, test } from 'node:test';
import request from 'supertest';
import { signInAs } from '../../../../tests/helpers/sign-in-as.js';

process.env.APP_BASE_URL = 'http://app.localhost';
process.env.STAFF_BASE_URL = 'http://staff.localhost';
process.env.SESSION_SECRET ??= 'test-only-session-value';
process.env.NODE_ENV = 'development';

const { createApp } = await import('../../../app.js');
const { query, closePool } = await import('../../../shared/db.js');
const { AUTH_FIXTURES } = await import('../../../shared/auth-fixtures.js');

const APP = 'app.localhost';
const ME = AUTH_FIXTURES.CUSTOMER.id; // the customer signInAs signs in as
const OTHER = '00000000-0000-4000-8000-0000000000b2'; // a second, test-only customer
const VALID = {
  registrationNumber: 'T14 AA1',
  make: 'Ford',
  model: 'Focus',
  manufactureYear: '2018',
  fuelType: 'PETROL',
};

async function ensureCustomer(id, email, fullName) {
  await query(
    `INSERT INTO app_user (id, email, role, email_verified_at)
     VALUES ($1, $2, 'CUSTOMER', now()) ON CONFLICT DO NOTHING`,
    [id, email],
  );
  await query(
    `INSERT INTO customer_profile (user_id, full_name, phone_number)
     VALUES ($1, $2, '+447700900000') ON CONFLICT DO NOTHING`,
    [id, fullName],
  );
}

async function removeTestVehicles() {
  // Bookings first: they point at the vehicle (US-VEH-03 AC1 makes them).
  await query(`DELETE FROM booking WHERE customer_id = $1 AND registration_snapshot LIKE 'T14%'`, [
    ME,
  ]);
  await query(
    `DELETE FROM vehicle WHERE owner_id IN ($1, $2) AND registration_number LIKE 'T14%'`,
    [ME, OTHER],
  );
}

// US-VEH-03 AC1 needs a real booking, so a bay, a service, a technician and a date of
// its own, all far from anything another test file uses. Removed in after().
const BOOKING_BAY = 14001;
const BOOKING_DAY = '2099-03-02';
const TECHNICIAN = '00000000-0000-4000-8000-0000000014f1';
const SERVICE = '11111111-1111-4111-8111-1111111114a1';

async function ensureBookingGarage() {
  await query('INSERT INTO bay (bay_number) VALUES ($1) ON CONFLICT DO NOTHING', [BOOKING_BAY]);
  await query('INSERT INTO calendar_day (day) VALUES ($1) ON CONFLICT DO NOTHING', [BOOKING_DAY]);
  await query(
    `INSERT INTO app_user (id, email, role, status)
     VALUES ($1, 't14-technician@test.invalid', 'TECHNICIAN', 'ACTIVE') ON CONFLICT DO NOTHING`,
    [TECHNICIAN],
  );
  await query(
    `INSERT INTO staff_profile (user_id, full_name) VALUES ($1, 'T14 Technician')
     ON CONFLICT DO NOTHING`,
    [TECHNICIAN],
  );
  await query(
    `INSERT INTO service_type (id, name, duration_minutes, price_pence)
     VALUES ($1, 'T14 test service', 60, 6000) ON CONFLICT DO NOTHING`,
    [SERVICE],
  );
}

async function removeBookingGarage() {
  await query('DELETE FROM service_type WHERE id = $1', [SERVICE]);
  await query('DELETE FROM staff_profile WHERE user_id = $1', [TECHNICIAN]);
  await query('DELETE FROM app_user WHERE id = $1', [TECHNICIAN]);
  await query('DELETE FROM calendar_day WHERE day = $1 AND NOT is_closed', [BOOKING_DAY]);
  await query('DELETE FROM bay WHERE bay_number = $1', [BOOKING_BAY]);
}

/**
 * A booking for my vehicle at 09:00 UTC on BOOKING_DAY. A hold (PENDING_PAYMENT) gets an
 * expires_at `holdMinutes` from now: negative means it has lapsed (BR-04).
 */
async function bookVehicle(vehicleId, registration, status, holdMinutes = 5) {
  const hold = status === 'PENDING_PAYMENT';
  await query(
    `INSERT INTO booking (customer_id, vehicle_id, created_by, service_type_id,
       service_name_snapshot, duration_minutes_snapshot, price_pence_snapshot, deposit_pence,
       balance_pence, registration_snapshot, day, start_at, end_at, bay_number, technician_id,
       status, balance_status, expires_at)
     VALUES ($1, $2, $1, $3, 'T14 test service', 60, 6000, 600, 5400, $4, $5,
       $5::date + time '09:00', $5::date + time '10:00', $6, $7, $8,
       CASE WHEN $9 THEN 'AWAITING_DEPOSIT' ELSE 'DEPOSIT_PAID' END,
       CASE WHEN $9 THEN now() + make_interval(mins => $10::int) END)`,
    [
      ME,
      vehicleId,
      SERVICE,
      registration,
      BOOKING_DAY,
      BOOKING_BAY,
      TECHNICIAN,
      status,
      hold,
      holdMinutes,
    ],
  );
}

async function insertVehicleFor(ownerId, registration) {
  const { rows } = await query(
    `INSERT INTO vehicle (owner_id, registration_number, make, model, manufacture_year, fuel_type)
     VALUES ($1, $2, 'Vauxhall', 'Corsa', 2015, 'DIESEL') RETURNING id`,
    [ownerId, registration],
  );
  return rows[0].id;
}

async function activeVehicleId(ownerId, registration) {
  const { rows } = await query(
    `SELECT id FROM vehicle
     WHERE owner_id = $1 AND registration_number = $2 AND archived_at IS NULL`,
    [ownerId, registration],
  );
  return rows[0]?.id;
}

async function accessDeniedCount(userId) {
  const { rows } = await query(
    `SELECT count(*)::int AS n FROM security_event
     WHERE event_type = 'ACCESS_DENIED' AND user_id = $1`,
    [userId],
  );
  return rows[0].n;
}

function csrfFrom(html) {
  return html.match(/name="_csrf" value="([^"]+)"/)?.[1];
}

async function signedInCustomer(app) {
  return signInAs(request.agent(app), AUTH_FIXTURES.CUSTOMER);
}

async function csrfToken(agent) {
  const page = await agent.get('/vehicles/new').set('Host', APP).expect(200);
  return csrfFrom(page.text);
}

async function post(agent, path, fields, status) {
  const _csrf = await csrfToken(agent);
  return agent
    .post(path)
    .set('Host', APP)
    .type('form')
    .send({ _csrf, ...fields })
    .expect(status);
}

async function myList(agent) {
  const page = await agent.get('/vehicles').set('Host', APP).expect(200);
  return page.text;
}

describe('vehicles reference feature', () => {
  let app;

  before(async () => {
    // These tests add and delete rows, so never against the development database.
    const { rows } = await query('SELECT current_database() AS name');
    assert.equal(rows[0].name, 'garage_test', 'Vehicles tests need the garage_test database');
    app = createApp();
    await ensureCustomer(ME, 't14-customer@test.invalid', 'Test Customer');
    await ensureCustomer(OTHER, 't14-other@test.invalid', 'Other Customer');
    await ensureBookingGarage();
  });

  beforeEach(() => removeTestVehicles());

  after(async () => {
    await removeTestVehicles();
    await removeBookingGarage();
    await closePool();
  });

  test('US-VEH-01 AC1: a valid vehicle appears in my list', async () => {
    const me = await signedInCustomer(app);
    const res = await post(me, '/vehicles', VALID, 302);
    assert.equal(res.headers.location, '/vehicles');
    const list = await myList(me);
    assert.match(list, /T14AA1/);
    assert.match(list, /Focus/);
  });

  test('US-VEH-01: invalid details re-show the form with my values and the errors', async () => {
    const me = await signedInCustomer(app);
    const res = await post(me, '/vehicles', { ...VALID, manufactureYear: '1800' }, 400);
    assert.match(res.text, /Enter a year from 1900/);
    assert.match(res.text, /value="Focus"/);
    assert.equal(await activeVehicleId(ME, 'T14AA1'), undefined);
  });

  test('US-VEH-01 AC2: the same plate in any spacing or case is refused on my account but allowed on another', async () => {
    const me = await signedInCustomer(app);
    await post(me, '/vehicles', VALID, 302);
    const res = await post(me, '/vehicles', { ...VALID, registrationNumber: 't14 aa1' }, 400);
    assert.match(res.text, /This vehicle is already on your account\./);
    // D-07: another customer may hold the same plate
    assert.ok(await insertVehicleFor(OTHER, 'T14AA1'));
  });

  test('US-VEH-01 AC3 [Sec]: an ownerId sent in the form is ignored and the vehicle is mine', async () => {
    const me = await signedInCustomer(app);
    await post(me, '/vehicles', { ...VALID, ownerId: OTHER }, 302);
    assert.ok(await activeVehicleId(ME, 'T14AA1'));
    assert.equal(await activeVehicleId(OTHER, 'T14AA1'), undefined);
  });

  test('US-VEH-02 AC1: my list shows only my own vehicles that are not archived', async () => {
    const me = await signedInCustomer(app);
    await insertVehicleFor(OTHER, 'T14BB2');
    await post(me, '/vehicles', VALID, 302);
    await post(me, '/vehicles', { ...VALID, registrationNumber: 'T14CC3' }, 302);
    await post(me, `/vehicles/${await activeVehicleId(ME, 'T14CC3')}/archive`, {}, 302);

    const list = await myList(me);
    assert.match(list, /T14AA1/);
    assert.doesNotMatch(list, /T14BB2/);
    assert.doesNotMatch(list, /T14CC3/);
  });

  test('US-VEH-02 AC2: saved edits are shown from then on', async () => {
    const me = await signedInCustomer(app);
    await post(me, '/vehicles', VALID, 302);
    const id = await activeVehicleId(ME, 'T14AA1');

    const form = await me.get(`/vehicles/${id}/edit`).set('Host', APP).expect(200);
    assert.match(form.text, /value="Focus"/);
    await post(me, `/vehicles/${id}`, { ...VALID, model: 'Fiesta' }, 302);
    assert.match(await myList(me), /Fiesta/);
  });

  test('US-VEH-02 AC3 [Sec]: another customer’s vehicle gets 403 and a security event, and is not changed', async () => {
    const me = await signedInCustomer(app);
    const theirs = await insertVehicleFor(OTHER, 'T14BB2');
    const before = await accessDeniedCount(ME);

    await me.get(`/vehicles/${theirs}/edit`).set('Host', APP).expect(403);
    await post(me, `/vehicles/${theirs}`, { ...VALID, registrationNumber: 'T14ZZ9' }, 403);
    await post(me, `/vehicles/${theirs}/archive`, {}, 403);

    assert.ok((await accessDeniedCount(ME)) >= before + 3);
    assert.ok(await activeVehicleId(OTHER, 'T14BB2')); // still there and not archived
  });

  test('US-VEH-02 AC3 [Sec]: a missing or badly formed vehicle ID gets the same 403', async () => {
    const me = await signedInCustomer(app);
    await me
      .get('/vehicles/00000000-0000-4000-8000-0000000000ff/edit')
      .set('Host', APP)
      .expect(403);
    await me.get('/vehicles/not-a-vehicle/edit').set('Host', APP).expect(403);
  });

  test('US-VEH-03 AC1, BR-43: a vehicle with an active booking cannot be removed (409)', async () => {
    const me = await signedInCustomer(app);
    // BR-04: CONFIRMED, REASSIGNMENT_REQUIRED and a live checkout hold are all active.
    for (const status of ['CONFIRMED', 'REASSIGNMENT_REQUIRED', 'PENDING_PAYMENT']) {
      await removeTestVehicles();
      await post(me, '/vehicles', VALID, 302);
      const id = await activeVehicleId(ME, 'T14AA1');
      await bookVehicle(id, 'T14AA1', status);

      const res = await post(me, `/vehicles/${id}/archive`, {}, 409);
      assert.match(res.text, /Cancel or complete this vehicle(’|&#39;|')s booking first/, status);
      assert.equal(await activeVehicleId(ME, 'T14AA1'), id, `${status}: still not archived`);
      assert.match(await myList(me), /T14AA1/);
    }
  });

  test('US-VEH-03 AC2, BR-04: a lapsed checkout hold does not block removal', async () => {
    const me = await signedInCustomer(app);
    await post(me, '/vehicles', VALID, 302);
    const id = await activeVehicleId(ME, 'T14AA1');
    await bookVehicle(id, 'T14AA1', 'PENDING_PAYMENT', -1);
    await post(me, `/vehicles/${id}/archive`, {}, 302);
    assert.doesNotMatch(await myList(me), /T14AA1/);
  });

  test('US-VEH-03 AC2: a removed vehicle disappears from my list', async () => {
    const me = await signedInCustomer(app);
    await post(me, '/vehicles', VALID, 302);
    await post(me, `/vehicles/${await activeVehicleId(ME, 'T14AA1')}/archive`, {}, 302);
    assert.doesNotMatch(await myList(me), /T14AA1/);
  });

  test('US-VEH-03 AC3: the same plate can be added again after removal', async () => {
    const me = await signedInCustomer(app);
    await post(me, '/vehicles', VALID, 302);
    await post(me, `/vehicles/${await activeVehicleId(ME, 'T14AA1')}/archive`, {}, 302);
    await post(me, '/vehicles', VALID, 302);
    assert.match(await myList(me), /T14AA1/);
  });

  test('NFR-SEC-08 [Sec]: a POST without the CSRF token is refused', async () => {
    const me = await signedInCustomer(app);
    await me.post('/vehicles').set('Host', APP).type('form').send(VALID).expect(403);
    assert.equal(await activeVehicleId(ME, 'T14AA1'), undefined);
  });

  test('NFR-SEC-03 [Sec]: a model containing <script> is shown as text', async () => {
    const me = await signedInCustomer(app);
    await post(me, '/vehicles', { ...VALID, model: '<script>alert(1)</script>' }, 302);
    const list = await myList(me);
    assert.match(list, /&lt;script&gt;alert\(1\)&lt;\/script&gt;/);
    assert.doesNotMatch(list, /<script>alert\(1\)<\/script>/);
  });

  test('NFR-SEC-01 [Sec]: vehicles are for signed-in customers on the customer portal only', async () => {
    // US-PUB-02 AC1: signed out, the customer is sent to sign in and back afterwards
    await request(app)
      .get('/vehicles')
      .set('Host', APP)
      .expect(302)
      .expect('Location', '/login?next=%2Fvehicles');
    await request(app).get('/vehicles').set('Host', 'staff.localhost').expect(404);
  });
});
