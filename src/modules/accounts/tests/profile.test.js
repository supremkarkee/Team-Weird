// US-ACC-01 (Application user stories), W-18, against ERD §2, through the real app and the
// garage_test database, signed in with tests/helpers/sign-in-as.js. The two test customers
// have fixed IDs and are reset before each test, not deleted, because other tables may
// keep rows that point at them.
import assert from 'node:assert/strict';
import { after, before, beforeEach, describe, test } from 'node:test';
import request from 'supertest';
import { signInAs } from '../../../../tests/helpers/sign-in-as.js';

process.env.APP_BASE_URL = 'http://app.localhost';
process.env.STAFF_BASE_URL = 'http://staff.localhost';
process.env.SESSION_SECRET ??= 'test-only-session-value';
process.env.NODE_ENV = 'development'; // plain-HTTP cookies for supertest

const { createApp } = await import('../../../app.js');
const { query, closePool } = await import('../../../shared/db.js');
const { getBillingDetails } = await import('../index.js');

const APP = 'app.localhost';
const ME = { id: '00000000-0000-4000-8000-000000000481', role: 'CUSTOMER' };
const OTHER = { id: '00000000-0000-4000-8000-000000000482', role: 'CUSTOMER' };
const STAFF = { id: '00000000-0000-4000-8000-000000000483', role: 'GARAGE_ADMIN' };
const ORIGINAL = {
  fullName: 'Tessa Profile',
  phoneNumber: '+447700900481',
  billingAddress: '1 Old Road, Leeds LS1 1AA',
};
const NEW = {
  fullName: '  Tessa New-Name  ',
  phoneNumber: '07700 900999',
  billingAddress: '  2 New Street, York YO1 1AA ',
};

let app;

/** Create or reset one test account to a known state. */
async function resetCustomer({ id }, email) {
  await query(
    `INSERT INTO app_user (id, email, role, status, email_verified_at)
     VALUES ($1, $2, 'CUSTOMER', 'ACTIVE', now())
     ON CONFLICT (id) DO UPDATE SET email = EXCLUDED.email, role = 'CUSTOMER', status = 'ACTIVE'`,
    [id, email],
  );
  await query(
    `INSERT INTO customer_profile (user_id, full_name, phone_number, billing_address)
     VALUES ($1, $2, $3, $4)
     ON CONFLICT (user_id) DO UPDATE SET full_name = EXCLUDED.full_name,
       phone_number = EXCLUDED.phone_number, billing_address = EXCLUDED.billing_address`,
    [id, ORIGINAL.fullName, ORIGINAL.phoneNumber, ORIGINAL.billingAddress],
  );
}

async function profileRow({ id }) {
  const { rows } = await query(
    `SELECT u.email, p.full_name, p.phone_number, p.billing_address
     FROM customer_profile p JOIN app_user u ON u.id = p.user_id WHERE p.user_id = $1`,
    [id],
  );
  return rows[0];
}

function csrfFrom(html) {
  return html.match(/name="_csrf" value="([^"]+)"/)?.[1];
}

async function signedIn(account = ME) {
  return signInAs(request.agent(app), account);
}

/** W-18: open the profile, then save the form, as a person would. */
async function save(agent, fields) {
  const page = await agent.get('/profile').set('Host', APP).expect(200);
  return agent
    .post('/profile')
    .set('Host', APP)
    .type('form')
    .send({ _csrf: csrfFrom(page.text), ...fields });
}

describe('US-ACC-01 keep my details up to date', () => {
  before(async () => {
    const { rows } = await query('SELECT current_database() AS name');
    assert.equal(rows[0].name, 'garage_test', 'Accounts tests need the garage_test database');
  });

  beforeEach(async () => {
    app = createApp();
    await resetCustomer(ME, 't48-me@test.invalid');
    await resetCustomer(OTHER, 't48-other@test.invalid');
    await query(
      `INSERT INTO app_user (id, email, role, status) VALUES ($1, 't48-staff@test.invalid',
         'GARAGE_ADMIN', 'ACTIVE') ON CONFLICT (id) DO NOTHING`,
      [STAFF.id],
    );
    await query(
      `INSERT INTO staff_profile (user_id, full_name) VALUES ($1, 'T48 Staff')
       ON CONFLICT DO NOTHING`,
      [STAFF.id],
    );
  });

  after(() => closePool());

  test('US-ACC-01 AC1: I see my full name, email, phone number and billing address', async () => {
    const page = await (await signedIn()).get('/profile').set('Host', APP).expect(200);
    for (const text of ['t48-me@test.invalid', ...Object.values(ORIGINAL)]) {
      assert.ok(page.text.includes(text), text);
    }
    assert.match(page.text, /href="\/change-password"/); // W-18: Change password
    assert.equal(page.text.includes('t48-other@test.invalid'), false);
  });

  test('US-ACC-01 AC2: valid details are saved, trimmed, with the phone in UK E.164', async () => {
    const me = await signedIn();
    const res = await save(me, NEW);
    assert.equal(res.status, 302);
    assert.equal(res.headers.location, '/profile');

    assert.deepEqual(await profileRow(ME), {
      email: 't48-me@test.invalid',
      full_name: 'Tessa New-Name',
      phone_number: '+447700900999', // ERD §2
      billing_address: '2 New Street, York YO1 1AA',
    });
    const page = await me.get('/profile').set('Host', APP).expect(200);
    assert.match(page.text, /Your details have been saved/);
  });

  test('US-ACC-01 AC2: future invoices use the new details (ERD §5)', async () => {
    await save(await signedIn(), NEW);
    // Checkout reads the billing details through this function to copy onto each new invoice
    assert.deepEqual(await getBillingDetails(ME.id), {
      fullName: 'Tessa New-Name',
      billingAddress: '2 New Street, York YO1 1AA',
    });
  });

  test('US-ACC-01 AC2: an empty billing address saves no address (checkout asks again, BR-48)', async () => {
    await save(await signedIn(), { ...NEW, billingAddress: '   ' });
    assert.equal((await profileRow(ME)).billing_address, null);
  });

  test('US-ACC-01 AC2, W-18: invalid values are refused with the reason and nothing changes', async () => {
    const res = await save(await signedIn(), {
      fullName: 'T',
      phoneNumber: '12345',
      billingAddress: 'x'.repeat(301),
    });
    assert.equal(res.status, 400);
    assert.match(res.text, /Enter your full name \(2 to 100 characters\)/);
    assert.match(res.text, /Enter a UK phone number, like 07700 900123/);
    assert.match(res.text, /300 characters or fewer/);
    assert.match(res.text, /value="12345"/); // what I typed is shown again
    assert.equal((await profileRow(ME)).full_name, ORIGINAL.fullName);
  });

  test('US-ACC-01 AC3 [Sec]: an update naming another customer changes only my own profile', async () => {
    const res = await save(await signedIn(), {
      ...NEW,
      id: OTHER.id,
      userId: OTHER.id,
      user_id: OTHER.id,
      customerId: OTHER.id,
      email: 't48-hijack@test.invalid',
      role: 'TECH_ADMIN',
    });
    assert.equal(res.status, 302);

    assert.equal((await profileRow(ME)).full_name, 'Tessa New-Name');
    const other = await profileRow(OTHER);
    assert.equal(other.full_name, ORIGINAL.fullName); // the other customer is untouched
    assert.equal(other.email, 't48-other@test.invalid');
    assert.equal((await profileRow(ME)).email, 't48-me@test.invalid'); // email is not edited here
    const { rows } = await query(`SELECT role FROM app_user WHERE id = $1`, [ME.id]);
    assert.equal(rows[0].role, 'CUSTOMER');
  });

  test('NFR-SEC-08 [Sec]: saving without the CSRF token is refused', async () => {
    const me = await signedIn();
    await me.post('/profile').set('Host', APP).type('form').send(NEW).expect(403);
    assert.equal((await profileRow(ME)).full_name, ORIGINAL.fullName);
  });

  test('NFR-SEC-03 [Sec]: a name containing <script> is shown as text', async () => {
    const me = await signedIn();
    await save(me, { ...NEW, fullName: '<script>alert(1)</script>' });
    const page = await me.get('/profile').set('Host', APP).expect(200);
    assert.match(page.text, /&lt;script&gt;alert\(1\)&lt;\/script&gt;/);
    assert.doesNotMatch(page.text, /<script>alert\(1\)<\/script>/);
  });

  test('NFR-SEC-01 [Sec]: the profile is only for signed-in customers on the customer portal', async () => {
    const out = await request(app).get('/profile').set('Host', APP).expect(302);
    assert.equal(out.headers.location, '/login?next=%2Fprofile'); // US-PUB-02
    await request(app).get('/profile').set('Host', 'staff.localhost').expect(404);
    const staff = await signInAs(request.agent(app), STAFF);
    await staff.get('/profile').set('Host', 'staff.localhost').expect(404);
  });
});
