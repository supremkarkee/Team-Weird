// US-VEH-01 to 03 (Application user stories) against ERD 2, through the real app
// and the real database (DATABASE_URL), signed in with the development stub.
// Every vehicle these tests create has a plate starting T14, and is deleted afterwards.
import assert from 'node:assert/strict';
import { after, before, beforeEach, describe, test } from 'node:test';
import request from 'supertest';

process.env.APP_BASE_URL = 'http://app.localhost';
process.env.STAFF_BASE_URL = 'http://staff.localhost';
process.env.SESSION_SECRET ??= 'test-only-session-value';
process.env.NODE_ENV = 'development';
process.env.DEV_SIGN_IN_ENABLED = 'true';

const { createApp } = await import('../../../app.js');
const { query, closePool } = await import('../../../shared/db.js');
const { AUTH_FIXTURES } = await import('../../../shared/auth-fixtures.js');

const APP = 'app.localhost';
const ME = AUTH_FIXTURES.CUSTOMER.id; // the customer the development stub signs in as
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

function removeTestVehicles() {
  return query(
    `DELETE FROM vehicle WHERE owner_id IN ($1, $2) AND registration_number LIKE 'T14%'`,
    [ME, OTHER],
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
  const agent = request.agent(app);
  const form = await agent.get('/__dev/sign-in').set('Host', APP).expect(200);
  await agent
    .post('/__dev/sign-in')
    .set('Host', APP)
    .type('form')
    .send({ _csrf: csrfFrom(form.text), role: 'CUSTOMER' })
    .expect(302);
  return agent;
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
    app = createApp();
    await ensureCustomer(ME, 't14-customer@test.invalid', 'Test Customer');
    await ensureCustomer(OTHER, 't14-other@test.invalid', 'Other Customer');
  });

  beforeEach(() => removeTestVehicles());

  after(async () => {
    await removeTestVehicles();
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

  test.todo(
    'US-VEH-03 AC1: a vehicle with an active booking cannot be removed (409); needs the real bookings check from T-22/T-43, the T-93 stub always says no booking',
  );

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
