// US-PUB-01 (application user stories) and W-01: the public home page, through the real
// app and the garage_test database. The test services have fixed IDs and are deleted
// afterwards. The hidden customer and technician have fixed IDs and are left in place,
// like the other test accounts, because the append-only security log may point at them.
import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import request from 'supertest';

process.env.APP_BASE_URL = 'http://app.localhost';
process.env.STAFF_BASE_URL = 'http://staff.localhost';
process.env.SESSION_SECRET ??= 'test-only-session-value';
// Made-up values (01632 960xxx is an Ofcom drama number), so the test does not depend on .env
process.env.GARAGE_CONTACT_PHONE = '01632 960301';
process.env.GARAGE_CONTACT_EMAIL = 't30-contact@garage.test';

const { createApp } = await import('../src/app.js');
const { query, closePool } = await import('../src/shared/db.js');
const garage = await import('../src/modules/garage/index.js');
const { ensureGarageConfig } = await import('./helpers/garage-config.js');

const APP = 'app.localhost';
const STAFF = 'staff.localhost';
const SERVICES = {
  active: { id: '00000000-0000-4000-8000-000000000301', name: 'T30 Active service' },
  switchedOff: { id: '00000000-0000-4000-8000-000000000302', name: 'T30 Switched-off service' },
  script: {
    id: '00000000-0000-4000-8000-000000000303',
    name: 'T30 <script>alert("x")</script>',
  },
};
const HIDDEN = {
  customer: {
    id: '00000000-0000-4000-8000-000000000304',
    email: 't30-hidden-customer@test.invalid',
    name: 'T30 Hidden Customer',
    phone: '+447700900304',
  },
  technician: {
    id: '00000000-0000-4000-8000-000000000305',
    email: 't30-hidden-technician@test.invalid',
    name: 'T30 Hidden Technician',
  },
};
const DAY_NAMES = ['Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday', 'Sunday'];

const app = createApp();

async function deleteTestServices() {
  await query('DELETE FROM service_type WHERE id = ANY ($1::uuid[])', [
    Object.values(SERVICES).map((s) => s.id),
  ]);
}

async function homePage(host = APP) {
  const response = await request(app).get('/').set('Host', host);
  assert.equal(response.status, 200);
  return response.text;
}

before(async () => {
  await ensureGarageConfig(query);
  await deleteTestServices();
  await query(
    `INSERT INTO service_type (id, name, duration_minutes, price_pence, is_active)
     VALUES ($1, $2, 120, 4550, true), ($3, $4, 60, 3000, true), ($5, $6, 180, 9999, true)`,
    [
      SERVICES.active.id,
      SERVICES.active.name,
      SERVICES.switchedOff.id,
      SERVICES.switchedOff.name,
      SERVICES.script.id,
      SERVICES.script.name,
    ],
  );

  // Data the page must never show (AC3)
  const { customer, technician } = HIDDEN;
  await query(
    `INSERT INTO app_user (id, email, role) VALUES ($1, $2, 'CUSTOMER'), ($3, $4, 'TECHNICIAN')
     ON CONFLICT (id) DO NOTHING`,
    [customer.id, customer.email, technician.id, technician.email],
  );
  await query(
    `INSERT INTO customer_profile (user_id, full_name, phone_number) VALUES ($1, $2, $3)
     ON CONFLICT DO NOTHING`,
    [customer.id, customer.name, customer.phone],
  );
  await query(
    `INSERT INTO staff_profile (user_id, full_name) VALUES ($1, $2) ON CONFLICT DO NOTHING`,
    [technician.id, technician.name],
  );
});

after(async () => {
  try {
    await deleteTestServices();
  } finally {
    await closePool();
  }
});

test('US-PUB-01 AC1: a visitor sees each active service with its price and duration', async () => {
  const html = await homePage();
  assert.match(html, /<td>T30 Active service<\/td>\s*<td>2 hours<\/td>\s*<td>£45\.50<\/td>/);
  assert.match(html, /<td>T30 Switched-off service<\/td>\s*<td>1 hour<\/td>\s*<td>£30\.00<\/td>/);
});

test('US-PUB-01 AC1: a visitor sees the opening days and hours from the garage settings', async () => {
  const settings = await garage.getSettings();
  const html = await homePage();
  for (const weekday of settings.operatingWeekdays) {
    assert.match(
      html,
      new RegExp(
        `<th scope="row">${DAY_NAMES[weekday - 1]}</th>\\s*<td>${settings.openingTime} to ${settings.closingTime}</td>`,
      ),
    );
  }
  for (const [index, day] of DAY_NAMES.entries()) {
    if (!settings.operatingWeekdays.includes(index + 1)) assert.doesNotMatch(html, new RegExp(day));
  }
});

test('US-PUB-01 AC1: a visitor sees the contact details', async () => {
  const html = await homePage();
  assert.match(html, /<a href="tel:01632960301">01632 960301<\/a>/);
  assert.match(html, /<a href="mailto:t30-contact@garage.test">t30-contact@garage.test<\/a>/);
});

test('W-01: the page has Sign in and Register buttons', async () => {
  const html = await homePage();
  assert.match(html, /<a href="\/login">Sign in<\/a>/);
  assert.match(html, /<a href="\/signup">Register<\/a>/);
});

test('US-PUB-01 AC2: a service that is switched off no longer appears', async () => {
  assert.match(await homePage(), /T30 Switched-off service/);
  await query('UPDATE service_type SET is_active = false WHERE id = $1', [SERVICES.switchedOff.id]);
  assert.doesNotMatch(await homePage(), /T30 Switched-off service/);
});

test('US-PUB-01 AC3 [Sec]: the page shows no customer, booking, staff or availability data', async () => {
  const html = await homePage();
  for (const hidden of [
    HIDDEN.customer.email,
    HIDDEN.customer.name,
    HIDDEN.customer.phone,
    HIDDEN.technician.email,
    HIDDEN.technician.name,
  ]) {
    assert.equal(html.includes(hidden), false, hidden);
  }
  // No bays, slots, bookings or settings other than the opening hours
  assert.doesNotMatch(html, /\bbay\b|\bslot|\bbooking|deposit|\bavailab/i);
  assert.doesNotMatch(html, /Europe\/London/);
});

test('NFR-SEC-03: a service name is escaped, not run as HTML', async () => {
  const html = await homePage();
  assert.match(html, /T30 &lt;script&gt;alert\(&quot;x&quot;\)&lt;\/script&gt;/);
  assert.equal(html.includes('<script>alert'), false);
});

test('W-01: the staff portal still shows the staff home page, not the public one', async () => {
  const html = await homePage(STAFF);
  assert.match(html, /Staff portal/);
  assert.doesNotMatch(html, /T30 Active service/);
});
