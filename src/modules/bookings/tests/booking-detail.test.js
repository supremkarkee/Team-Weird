// T-55, US-BK-08 (W-16): one of the customer's own bookings, through the real app against real
// PostgreSQL in a schema of this file's own (helpers/own-schema.js). T-57 will write the
// service record and the balance; here the tests insert what it leaves.
import assert from 'node:assert/strict';
import { after, before, beforeEach, describe, test } from 'node:test';
import request from 'supertest';

import { signInAs } from '../../../../tests/helpers/sign-in-as.js';
import { createOwnSchema } from './helpers/own-schema.js';

process.env.APP_BASE_URL = 'http://app.localhost';
process.env.STAFF_BASE_URL = 'http://staff.localhost';
process.env.NODE_ENV = 'development'; // plain-HTTP session cookies, as the other app tests

const TABLES = [
  'garage_config',
  'app_user',
  'staff_profile',
  'customer_profile',
  'booking',
  'service_record',
  'payment_transaction',
  'invoice',
  'session',
  'security_event',
];
const own = await createOwnSchema('t55_detail', TABLES);

const { pool } = await import('../../../shared/db.js');
const { createApp } = await import('../../../app.js');
const { getMyBooking } = await import('../booking-detail.js');
const { ForbiddenError } = await import('../../../shared/errors.js');

const HOST = 'app.localhost';
const ME = Object.freeze({ id: '00000000-0000-4000-8000-0000000055c1', role: 'CUSTOMER' });
const OTHER = Object.freeze({ id: '00000000-0000-4000-8000-0000000055c2', role: 'CUSTOMER' });
const ADMIN = Object.freeze({ id: '00000000-0000-4000-8000-0000000055a1', role: 'GARAGE_ADMIN' });
const TECH = '00000000-0000-4000-8000-0000000055e1';
const SERVICE = '11111111-1111-4111-8111-1111111155a1';
const CAR = '33333333-3333-4333-8333-3333333355a1';

const app = createApp();

before(async () => {
  const { rows } = await pool.query(`SELECT current_setting('search_path') AS path`);
  assert.equal(rows[0].path, own.schema);
});

after(async () => {
  await pool.end();
  await own.drop();
});

let bay;
beforeEach(async () => {
  bay = 0;
  await pool.query(`TRUNCATE ${TABLES.join(', ')}`);
  await pool.query(
    `INSERT INTO garage_config (time_zone, operating_days, opening_time, closing_time,
       horizon_days, deposit_percent, self_cancel_minutes, max_active_bookings,
       max_checkout_holds, no_show_grace_minutes, contact_phone, contact_email)
     VALUES ('Europe/London', 'MON-FRI', '09:00', '17:00', 60, 10, 120, 2, 1, 30,
       '+441130000055', 'garage@test.invalid')`,
  );
  await pool.query(
    `INSERT INTO app_user (id, email, role, status, email_verified_at) VALUES
       ($1, 't55-me@test.invalid', 'CUSTOMER', 'ACTIVE', now()),
       ($2, 't55-other@test.invalid', 'CUSTOMER', 'ACTIVE', now()),
       ($3, 't55-admin@test.invalid', 'GARAGE_ADMIN', 'ACTIVE', now()),
       ($4, 't55-tech@test.invalid', 'TECHNICIAN', 'ACTIVE', now())`,
    [ME.id, OTHER.id, ADMIN.id, TECH],
  );
  await pool.query(`INSERT INTO staff_profile (user_id, full_name) VALUES ($1, 'Tess Spanner')`, [
    TECH,
  ]);
});

/** A £60.00 booking of mine at 09:00 London on 6 July 2099, confirmed `minutesAgo`. */
async function book({
  status = 'CONFIRMED',
  balance = 'DEPOSIT_PAID',
  minutesAgo = 5,
  customer = ME.id,
} = {}) {
  bay += 1;
  const cancelled = ['CUSTOMER_CANCELLED', 'CANCELLED_ADMIN'].includes(status);
  const { rows } = await pool.query(
    `INSERT INTO booking (customer_id, vehicle_id, created_by, service_type_id,
       service_name_snapshot, duration_minutes_snapshot, price_pence_snapshot, deposit_pence,
       balance_pence, registration_snapshot, day, start_at, end_at, bay_number, technician_id,
       status, balance_status, confirmed_at, expires_at, cancelled_at, cancellation_reason)
     VALUES ($1, $2, $1, $3, 'Full service', 60, 6000, 600, 5400, 'T55 CAR', '2099-07-06',
       '2099-07-06T08:00:00Z', '2099-07-06T09:00:00Z', $4::int,
       CASE WHEN $4::int = 1 THEN $5::uuid ELSE gen_random_uuid() END, $6, $7,
       now() - make_interval(mins => $8::int),
       CASE WHEN $6 = 'PENDING_PAYMENT' THEN now() + interval '5 minutes' END, $9, $10)
     RETURNING id`,
    [
      customer,
      CAR,
      SERVICE,
      bay,
      TECH,
      status,
      balance,
      minutesAgo,
      cancelled ? '2099-01-05T12:30:00Z' : null,
      status === 'CANCELLED_ADMIN' ? 'PRIVATE GARAGE REASON' : null,
    ],
  );
  return rows[0].id;
}

let serial = 0;
/** A money row, with the invoice or credit note `number` if one was issued. */
async function money(bookingId, type, amount, { status = 'SUCCEEDED', number, of, replaces } = {}) {
  serial += 1;
  const outside = type === 'MANUAL_SETTLEMENT' || Boolean(replaces);
  const { rows } = await pool.query(
    `INSERT INTO payment_transaction (booking_id, type, status, amount_pence, idempotency_key,
       gateway_tx_ref, refunds_transaction_id, replaces_transaction_id, external_reference,
       processed_by, reason, gateway_payment_token_encrypted)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, 'PRIVATE REFUND REASON', $11) RETURNING id`,
    [
      bookingId,
      type,
      status,
      amount,
      outside ? null : `t55-${serial}`,
      outside ? null : `PRIVATE-REF-${serial}`,
      of ?? null,
      replaces ?? null,
      outside ? 'PRIVATE-TILL-REF' : null,
      outside ? ADMIN.id : null,
      type === 'DEPOSIT' ? 'PRIVATE-TOKEN' : null,
    ],
  );
  if (number) {
    await pool.query(
      `INSERT INTO invoice (invoice_number, document_type, transaction_id, booking_id,
         customer_name_snapshot, billing_address_snapshot, registration_snapshot,
         service_name_snapshot, amount_pence, issued_at)
       VALUES ($1, $2, $3, $4, 'Mae <b>Customer</b>', E'9 Mill Lane\\nLeeds', 'T55 CAR',
         'Full service', $5, '2099-01-05T12:00:00Z'::timestamptz + make_interval(secs => $6))`,
      [
        number,
        number.startsWith('CN') ? 'CREDIT_NOTE' : 'INVOICE',
        rows[0].id,
        bookingId,
        amount,
        serial,
      ],
    );
  }
  return rows[0].id;
}

const complete = (bookingId, { mileage = 42000 } = {}) =>
  pool.query(
    `INSERT INTO service_record (booking_id, vehicle_id, technician_id, work_notes,
       mileage_at_service, completed_at)
     VALUES ($1, $2, $3, E'Changed the oil.\\n<script>x()</script>', $4, '2099-07-06T09:10:00Z')`,
    [bookingId, CAR, TECH, mileage],
  );

async function signedIn(account = ME) {
  const agent = request.agent(app);
  await signInAs(agent, account);
  return (path) => agent.get(path).set('Host', HOST);
}

/** The <dd> text after each <dt> label; the last one wins if a label repeats. */
function facts(html) {
  const pairs = [...html.matchAll(/<dt>([^<]+)<\/dt>\s*<dd[^>]*>([\s\S]*?)<\/dd>/g)];
  return Object.fromEntries(pairs.map(([, k, v]) => [k, v.replace(/<[^>]+>/g, '').trim()]));
}
const CANCEL_BUTTON = /<form method="get" action="\/bookings\/[0-9a-f-]+\/cancel">/;

describe('T-55 / W-16: booking detail', () => {
  test('W-16, US-BK-04: inside the window: details, money, and Cancel with its deadline', async () => {
    const id = await book();
    await money(id, 'DEPOSIT', 600, { number: 'INV-000001' });
    const page = await (await signedIn())(`/bookings/${id}`).expect(200);
    const f = facts(page.text);
    assert.equal(f.Status, 'Confirmed');
    assert.equal(f.Vehicle, 'T55 CAR');
    assert.equal(f.Date.replace(',', ''), 'Monday 6 July 2099');
    assert.equal(f.Time, '09:00', 'London time, in summer');
    assert.equal(f.Price, '£60.00');
    assert.equal(f.Paid, '£6.00');
    assert.equal(f.Remaining, '£54.00');
    assert.match(page.text, /Full service \(60 minutes\)/, 'BR-30 snapshot');
    assert.match(page.text, CANCEL_BUTTON);
    assert.match(page.text, /full deposit refund until \w+,? \d+ \w+ at \d\d:\d\d/);
    assert.equal(page.headers['cache-control'], 'no-store');
  });

  test('US-BK-04 AC2, BR-25: after the window, contact details instead of Cancel', async () => {
    const id = await book({ minutesAgo: 121 });
    const page = await (await signedIn())(`/bookings/${id}`).expect(200);
    assert.doesNotMatch(page.text, CANCEL_BUTTON);
    assert.match(page.text, /cancelling online ended/);
    assert.match(page.text, /\+441130000055/);
    assert.match(page.text, /garage@test\.invalid/);
  });

  test('US-BK-05 AC1: a flagged booking says the garage is rearranging it, with the same window', async () => {
    const get = await signedIn();
    const inside = await book({ status: 'REASSIGNMENT_REQUIRED' });
    const page = await get(`/bookings/${inside}`).expect(200);
    assert.match(page.text, /The garage is rearranging this booking/);
    assert.match(page.text, CANCEL_BUTTON);

    const outside = await book({ status: 'REASSIGNMENT_REQUIRED', minutesAgo: 121 });
    const later = await get(`/bookings/${outside}`).expect(200);
    assert.match(later.text, /The garage is rearranging this booking/);
    assert.doesNotMatch(later.text, CANCEL_BUTTON);
    assert.match(later.text, /garage@test\.invalid/);
  });

  test('US-BK-08 AC1: a completed booking shows its work notes, mileage and every invoice', async () => {
    const id = await book({ status: 'COMPLETED', balance: 'SETTLED' });
    await complete(id);
    await money(id, 'DEPOSIT', 600, { number: 'INV-000001' });
    const balance = await money(id, 'BALANCE', 5400, { number: 'INV-000002' });
    await money(id, 'SERVICE_REFUND', 1000, { number: 'CN-000001', of: balance });
    const page = await (await signedIn())(`/bookings/${id}`).expect(200);
    const f = facts(page.text);
    assert.equal(f.Status, 'Completed');
    assert.match(page.text, /Changed the oil\./);
    assert.equal(f.Mileage, '42000');
    assert.equal(f.Completed.replace(',', ''), 'Monday 6 July at 10:10');
    assert.equal(f.Paid, '£60.00');
    assert.equal(f.Refunded, '£10.00');
    assert.equal(f.Remaining, '£0.00');
    const documents = [...page.text.matchAll(/<summary>([^<]+)<\/summary>/g)].map(([, s]) => s);
    assert.deepEqual(documents, [
      'Invoice INV-000001: £6.00',
      'Invoice INV-000002: £54.00',
      'Credit note CN-000001: £10.00',
    ]);
    assert.match(page.text, /9 Mill Lane\nLeeds/);
    assert.doesNotMatch(page.text, CANCEL_BUTTON);
  });

  test('a completed booking without a mileage leaves the line out', async () => {
    const id = await book({ status: 'COMPLETED', balance: 'SETTLED' });
    await complete(id, { mileage: null });
    const page = await (await signedIn())(`/bookings/${id}`).expect(200);
    assert.match(page.text, /Work notes/);
    assert.doesNotMatch(page.text, /Mileage/);
  });

  test('US-BK-10 AC2, BR-38: a balance that could not be taken is still owed, to the garage', async () => {
    const id = await book({ status: 'COMPLETED', balance: 'OUTSTANDING' });
    await complete(id);
    await money(id, 'DEPOSIT', 600, { number: 'INV-000001' });
    await money(id, 'BALANCE', 5400, { status: 'FAILED' });
    const page = await (await signedIn())(`/bookings/${id}`).expect(200);
    const f = facts(page.text);
    assert.equal(f.Paid, '£6.00', 'a failed charge is not a payment');
    assert.equal(f.Remaining, '£54.00');
    assert.match(page.text, /could not take the remaining £54\.00/);
  });

  test('F/C-4.1: a balance settled at the garage counts as paid', async () => {
    const id = await book({ status: 'COMPLETED', balance: 'SETTLED' });
    await complete(id);
    await money(id, 'DEPOSIT', 600);
    await money(id, 'MANUAL_SETTLEMENT', 5400, { number: 'INV-000002' });
    const f = facts((await (await signedIn())(`/bookings/${id}`)).text);
    assert.equal(f.Paid, '£60.00');
    assert.equal(f.Remaining, '£0.00');
    assert.equal(f.For, 'Balance, paid to the garage');
  });

  test('W-16: cancelled, no-show and unresolved bookings say so, with nothing left to pay', async () => {
    const get = await signedIn();
    for (const [status, message] of [
      ['CUSTOMER_CANCELLED', /You cancelled this booking on Monday,? 5 January at 12:30/],
      ['CANCELLED_ADMIN', /The garage cancelled this booking on Monday,? 5 January at 12:30/],
      ['NO_SHOW', /marked as a no-show/],
      ['UNRESOLVED', /could not rearrange this booking in time/],
    ]) {
      const id = await book({ status });
      await money(id, 'DEPOSIT', 600);
      const page = await get(`/bookings/${id}`).expect(200);
      assert.match(page.text, message, status);
      assert.equal(facts(page.text).Remaining, '£0.00', `BR-40: ${status}`);
      assert.doesNotMatch(page.text, CANCEL_BUTTON, status);
      assert.doesNotMatch(page.text, /will be taken/, status);
    }
  });

  test('BR-28: a refund is pending until it succeeds, here or outside the system', async () => {
    const get = await signedIn();
    const id = await book({ status: 'CUSTOMER_CANCELLED' });
    const deposit = await money(id, 'DEPOSIT', 600);
    const failed = await money(id, 'DEPOSIT_REFUND', 600, { status: 'FAILED', of: deposit });
    let f = facts((await get(`/bookings/${id}`)).text);
    assert.equal(f['Refund pending'], '£6.00');
    assert.equal(f.Refunded, undefined);

    await money(id, 'DEPOSIT_REFUND', 600, { of: deposit, replaces: failed });
    f = facts((await get(`/bookings/${id}`)).text);
    assert.equal(f['Refund pending'], undefined);
    assert.equal(f.Refunded, '£6.00');
  });

  test('BR-09, BR-22 [Sec]: no technician, bay, card token or private garage detail', async () => {
    const get = await signedIn();
    for (const status of ['CONFIRMED', 'COMPLETED', 'CANCELLED_ADMIN']) {
      const id = await book({ status });
      await complete(id);
      const deposit = await money(id, 'DEPOSIT', 600, { number: `INV-${status}` });
      await money(id, 'DEPOSIT_REFUND', 600, { of: deposit });
      const page = await get(`/bookings/${id}`).expect(200);
      assert.doesNotMatch(page.text, /Tess|Spanner|technician|\bbay\b|PRIVATE/i, status);
      assert.ok(!page.text.includes(TECH));
    }
  });

  test('NFR-SEC-03 [Sec]: work notes and invoice names are escaped', async () => {
    const id = await book({ status: 'COMPLETED', balance: 'SETTLED' });
    await complete(id);
    await money(id, 'DEPOSIT', 600, { number: 'INV-000001' });
    const page = await (await signedIn())(`/bookings/${id}`).expect(200);
    assert.match(page.text, /&lt;script&gt;x\(\)/);
    assert.match(page.text, /Mae &lt;b&gt;Customer/);
    assert.doesNotMatch(page.text, /<script>x|<b>Customer/);
  });

  test("US-BK-07 AC2 [Sec], MS-BK-01: another customer's booking returns 403, and is logged", async () => {
    const id = await book({ customer: OTHER.id });
    const get = await signedIn();
    await get(`/bookings/${id}`).expect(403);
    await get(`/bookings/${id}?customerId=${OTHER.id}`).expect(403);
    await get('/bookings/99999999-9999-4999-8999-999999999999').expect(403);
    await get('/bookings/not-an-id').expect(403);
    const { rows } = await pool.query(
      `SELECT count(*)::int AS n FROM security_event
       WHERE event_type = 'ACCESS_DENIED' AND user_id = $1`,
      [ME.id],
    );
    assert.equal(rows[0].n, 4);
  });

  test('NFR-SEC-01 [Sec]: customers only, on the customer portal', async () => {
    const id = await book();
    await assert.rejects(getMyBooking(ADMIN, id), ForbiddenError);
    const signedOut = await request(app).get(`/bookings/${id}`).set('Host', HOST);
    assert.equal(signedOut.status, 302);
    assert.match(signedOut.headers.location, /^\/login\?next=/);
    const staff = request.agent(app);
    await signInAs(staff, ADMIN);
    await staff.get(`/bookings/${id}`).set('Host', 'staff.localhost').expect(404);
  });

  test('a checkout goes to W-13; W-14 goes to W-16 once the booking has moved on', async () => {
    const get = await signedIn();
    for (const status of ['PENDING_PAYMENT', 'EXPIRED']) {
      const id = await book({ status, balance: 'AWAITING_DEPOSIT' });
      const res = await get(`/bookings/${id}`).expect(302);
      assert.equal(res.headers.location, `/book/hold/${id}`);
      await get(`/book/hold/${id}`).expect(200);
    }
    for (const status of ['REASSIGNMENT_REQUIRED', 'COMPLETED', 'CUSTOMER_CANCELLED']) {
      const id = await book({ status });
      const res = await get(`/book/hold/${id}`).expect(302);
      assert.equal(res.headers.location, `/bookings/${id}`, status);
    }
    const theirs = await book({ status: 'COMPLETED', customer: OTHER.id });
    await get(`/book/hold/${theirs}`).expect(403);
  });

  test("W-14 links to its invoice, and W-17 back to the booking's details", async () => {
    const id = await book();
    await money(id, 'DEPOSIT', 600, { number: 'INV-000001' });
    const get = await signedIn();
    const confirmed = await get(`/book/hold/${id}`).expect(200);
    assert.ok(confirmed.text.includes(`<a href="/bookings/${id}#invoices">INV-000001</a>`));
    assert.match((await get(`/bookings/${id}`)).text, /id="invoices"/);
    assert.ok((await get(`/bookings/${id}/cancel`)).text.includes(`href="/bookings/${id}"`));
  });
});
