// T-53, US-BK-04, US-BK-05 (W-17; F/C-2.1): a customer cancels their own booking, through the
// real app with a fake gateway, against real PostgreSQL in a schema of this file's own
// (helpers/own-schema.js), so the race test uses several connections.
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
  'bay',
  'calendar_day',
  'technician_unavailability',
  'app_user',
  'staff_profile',
  'customer_profile',
  'vehicle',
  'booking',
  'payment_transaction',
  'invoice',
  'session',
  'security_event',
  'audit_event',
];
const own = await createOwnSchema('t53_cancel', TABLES, {
  sequences: ['invoice_number_seq', 'credit_note_number_seq'],
});

const { pool } = await import('../../../shared/db.js');
const { createApp } = await import('../../../app.js');
const { cancelOwnBooking } = await import('../self-cancel.js');
const { activeBookingsBetween } = await import('../repository.js');
const { createTokenCrypto } = await import('../../payments/crypto.js');
const { GatewayError } = await import('../../payments/gateway-client.js');
const { ConflictError, ForbiddenError } = await import('../../../shared/errors.js');

const HOST = 'app.localhost';
const ME = Object.freeze({ id: '00000000-0000-4000-8000-0000000053c1', role: 'CUSTOMER' });
const OTHER = Object.freeze({ id: '00000000-0000-4000-8000-0000000053c2', role: 'CUSTOMER' });
const ADMIN = Object.freeze({ id: '00000000-0000-4000-8000-0000000053a1', role: 'GARAGE_ADMIN' });
const TECH = '00000000-0000-4000-8000-0000000053e1';
const SERVICE = '11111111-1111-4111-8111-1111111153a1';
const CAR = '33333333-3333-4333-8333-3333333353a1';
const tokenCrypto = createTokenCrypto({ tokenEncryptionKey: 'ab'.repeat(32) });

/** A fake gateway for refunds: `answer` is 'ok', 'declined' or 'down' (no answer). */
function fakeGateway() {
  const gateway = {
    answer: 'ok',
    refunds: [],
    async refund(input) {
      const { rows } = await pool.query('SELECT status FROM booking WHERE id = $1', [
        input.bookingId,
      ]);
      gateway.refunds.push({ ...input, bookingStatusSeen: rows[0].status });
      if (gateway.answer === 'down') throw new GatewayError('GATEWAY_TIMEOUT');
      if (gateway.answer === 'declined') return { status: 'FAILED', failureCode: 'refund_failed' };
      return { status: 'SUCCEEDED', refundRef: `rf_${input.bookingId.slice(0, 8)}` };
    },
  };
  return gateway;
}

before(async () => {
  const { rows } = await pool.query(`SELECT current_setting('search_path') AS path`);
  assert.equal(rows[0].path, own.schema);
});

after(async () => {
  await pool.end();
  await own.drop();
});

let gateway;
let app;
beforeEach(async () => {
  await pool.query(`TRUNCATE ${[...TABLES, 'service_type'].join(', ')}`);
  await pool.query(
    `INSERT INTO garage_config (time_zone, operating_days, opening_time, closing_time,
       horizon_days, deposit_percent, self_cancel_minutes, max_active_bookings,
       max_checkout_holds, no_show_grace_minutes, contact_phone, contact_email)
     VALUES ('Europe/London', 'MON-FRI', '09:00', '17:00', 60, 10, 120, 2, 1, 30,
       '+441130000053', 'garage@test.invalid')`,
  );
  await pool.query(
    `INSERT INTO app_user (id, email, role, status, email_verified_at) VALUES
       ($1, 't53-me@test.invalid', 'CUSTOMER', 'ACTIVE', now()),
       ($2, 't53-other@test.invalid', 'CUSTOMER', 'ACTIVE', now()),
       ($3, 't53-admin@test.invalid', 'GARAGE_ADMIN', 'ACTIVE', now())`,
    [ME.id, OTHER.id, ADMIN.id],
  );
  gateway = fakeGateway();
  app = createApp({ paymentDeps: { gateway, tokenCrypto } });
});

/**
 * A booking of mine, 09:00 to 10:00 London two days from now, confirmed `minutesAgo` by the
 * database clock, with the paid deposit and invoice T-41 leaves.
 */
async function book({ minutesAgo = 5, status = 'CONFIRMED', deposit = true } = {}) {
  const { rows } = await pool.query(
    `INSERT INTO booking (customer_id, vehicle_id, created_by, service_type_id,
       service_name_snapshot, duration_minutes_snapshot, price_pence_snapshot, deposit_pence,
       balance_pence, registration_snapshot, day, start_at, end_at, bay_number, technician_id,
       status, balance_status, confirmed_at)
     SELECT $1, $2, $1, $3, 'Full service', 60, 6000, 600, 5400, 'T53 CAR', d,
       (d + time '09:00') AT TIME ZONE 'Europe/London',
       (d + time '10:00') AT TIME ZONE 'Europe/London', 7, $4, $5, 'DEPOSIT_PAID',
       now() - make_interval(secs => $6)
     FROM (SELECT (now() AT TIME ZONE 'Europe/London')::date + 2 AS d) AS t
     RETURNING id`,
    [ME.id, CAR, SERVICE, TECH, status, minutesAgo * 60],
  );
  const id = rows[0].id;
  if (deposit) {
    const paid = await pool.query(
      `INSERT INTO payment_transaction (booking_id, type, status, amount_pence, idempotency_key,
         gateway_tx_ref, completed_at)
       VALUES ($1, 'DEPOSIT', 'SUCCEEDED', 600, $2, $3, now()) RETURNING id`,
      [id, `${id}:DEPOSIT`, `ch_${id.slice(0, 8)}`],
    );
    await pool.query(
      `INSERT INTO invoice (invoice_number, document_type, transaction_id, booking_id,
         customer_name_snapshot, billing_address_snapshot, registration_snapshot,
         service_name_snapshot, amount_pence)
       VALUES ('INV-' || $3, 'INVOICE', $1, $2, 'Mae Customer', '9 Mill Lane', 'T53 CAR',
         'Full service', 600)`,
      [paid.rows[0].id, id, id.slice(0, 6)],
    );
  }
  return id;
}

async function signedIn(account = ME) {
  const agent = request.agent(app);
  await signInAs(agent, account);
  const get = (path) => agent.get(path).set('Host', HOST);
  const post = (path, body) => agent.post(path).set('Host', HOST).type('form').send(body);
  return { get, post };
}

const csrfFrom = (html) => html.match(/name="_csrf" value="([^"]+)"/)?.[1];

/** Open W-17 as `who`, then press Cancel booking. */
async function pressCancel(who, id, body = {}) {
  const page = await who.get(`/bookings/${id}/cancel`);
  return who.post(`/bookings/${id}/cancel`, { _csrf: csrfFrom(page.text), ...body });
}

const row = async (id) =>
  (
    await pool.query(
      `SELECT status, cancelled_at, cancelled_by, cancellation_reason,
              cancellation_refund_percent FROM booking WHERE id = $1`,
      [id],
    )
  ).rows[0];

const refunds = async (id) =>
  (
    await pool.query(
      `SELECT status, amount_pence FROM payment_transaction
       WHERE booking_id = $1 AND type = 'DEPOSIT_REFUND'`,
      [id],
    )
  ).rows;

const audits = async (id) =>
  (
    await pool.query(
      `SELECT action, from_state, to_state, actor_user_id, actor_role_snapshot
       FROM audit_event WHERE entity_id = $1`,
      [id],
    )
  ).rows;

const denied = async () =>
  (await pool.query(`SELECT user_id FROM security_event WHERE event_type = 'ACCESS_DENIED'`)).rows;

const FORM = /<form method="post" action="\/bookings\//;

describe('T-53 / US-BK-04: cancel soon after booking', () => {
  test('W-17: inside the window, the page shows the full refund and the deadline', async () => {
    const id = await book();
    const page = await (await signedIn()).get(`/bookings/${id}/cancel`).expect(200);
    assert.match(page.text, /£6\.00 deposit will be refunded in full/);
    assert.match(page.text, /You can cancel online until \w+ \d+ \w+ at \d\d:\d\d/);
    assert.match(page.text, /T53 CAR/);
    assert.match(page.text, FORM);
    assert.equal(page.headers['cache-control'], 'no-store');
    assert.doesNotMatch(page.text, /technician|\bbay\b/i, 'BR-09');
    assert.equal((await row(id)).status, 'CONFIRMED', 'opening the page changes nothing');
  });

  test('US-BK-04 AC1, TR-08: cancelling refunds the whole deposit and frees the slot', async () => {
    const id = await book();
    const { rows } = await pool.query('SELECT start_at, end_at FROM booking WHERE id = $1', [id]);
    const active = () => activeBookingsBetween(rows[0].start_at, rows[0].end_at);
    assert.equal((await active()).length, 1);

    const me = await signedIn();
    const res = await pressCancel(me, id);
    assert.equal(res.status, 303);
    assert.equal(res.headers.location, `/bookings/${id}/cancel`);

    const b = await row(id);
    assert.equal(b.status, 'CUSTOMER_CANCELLED');
    assert.ok(b.cancelled_at);
    assert.equal(b.cancelled_by, ME.id);
    assert.equal(b.cancellation_reason, null);
    assert.equal(b.cancellation_refund_percent, null, 'ERD §4: admin only');
    assert.deepEqual(await active(), [], 'BR-04: the bay and technician are free');

    assert.deepEqual(await refunds(id), [{ status: 'SUCCEEDED', amount_pence: 600 }]);
    assert.equal(gateway.refunds.length, 1);
    assert.equal(gateway.refunds[0].chargeRef, `ch_${id.slice(0, 8)}`, 'to the original charge');
    assert.deepEqual(await audits(id), [
      {
        action: 'BOOKING_CANCELLED_BY_CUSTOMER',
        from_state: 'CONFIRMED',
        to_state: 'CUSTOMER_CANCELLED',
        actor_user_id: ME.id,
        actor_role_snapshot: 'CUSTOMER',
      },
    ]);

    const page = await me.get(res.headers.location).expect(200);
    assert.match(page.text, /Your booking is cancelled/);
    assert.match(page.text, /£6\.00 deposit has been refunded in full/);
    assert.match(page.text, /Credit note: CN-\d{6}/);
    assert.doesNotMatch(page.text, FORM);
  });

  test('BR-18: the cancellation has committed before the gateway is asked', async () => {
    const id = await book();
    await pressCancel(await signedIn(), id);
    // The fake reads the booking on another connection, so it sees committed data only.
    assert.equal(gateway.refunds[0].bookingStatusSeen, 'CUSTOMER_CANCELLED');
  });

  for (const [answer, status] of [
    ['declined', 'FAILED'],
    ['down', 'PENDING'],
  ]) {
    test(`BR-28: gateway ${answer}: the booking stays cancelled and W-17 says refund pending`, async () => {
      gateway.answer = answer;
      const id = await book();
      const me = await signedIn();
      assert.equal((await pressCancel(me, id)).status, 303);
      assert.equal((await row(id)).status, 'CUSTOMER_CANCELLED');
      assert.deepEqual(await refunds(id), [{ status, amount_pence: 600 }]);
      const page = await me.get(`/bookings/${id}/cancel`).expect(200);
      assert.match(page.text, /£6\.00 deposit refund is pending/);
      assert.doesNotMatch(page.text, /has been refunded/);
    });
  }

  test('US-BK-04 AC2, BR-25: after the window, contact details replace Cancel; a POST is a 409', async () => {
    const id = await book({ minutesAgo: 121 });
    const me = await signedIn();
    const page = await me.get(`/bookings/${id}/cancel`).expect(200);
    assert.match(page.text, /\+441130000053/);
    assert.match(page.text, /garage@test\.invalid/);
    assert.doesNotMatch(page.text, FORM);

    const res = await pressCancel(me, id); // sent anyway, from another page's token
    assert.equal(res.status, 409);
    assert.match(res.text, /please contact the garage/);
    assert.equal((await row(id)).status, 'CONFIRMED');
    assert.deepEqual(await refunds(id), []);
  });

  test('BR-23, CFG-12, BR-45: the window is 2 hours from confirmed_at by the database clock', async () => {
    const inside = await book({ minutesAgo: 119 });
    await cancelOwnBooking(ME, inside, { paymentDeps: { gateway, tokenCrypto } });
    assert.equal((await row(inside)).status, 'CUSTOMER_CANCELLED');

    const outside = await book({ minutesAgo: 120.05 });
    await assert.rejects(cancelOwnBooking(ME, outside), /window_closed/);

    await pool.query('UPDATE garage_config SET self_cancel_minutes = 180');
    await cancelOwnBooking(ME, outside, { paymentDeps: { gateway, tokenCrypto } });
    assert.equal((await row(outside)).status, 'CUSTOMER_CANCELLED', 'CFG-12 is read, not fixed');
  });

  test("US-BK-04 AC3 [Sec], MS-BK-01: another customer's booking returns 403, logged, unchanged", async () => {
    const id = await book();
    const other = await signedIn(OTHER);
    await other.get(`/bookings/${id}/cancel`).expect(403);
    const token = csrfFrom((await other.get('/book').expect(200)).text);
    await other.post(`/bookings/${id}/cancel`, { _csrf: token, customerId: ME.id }).expect(403);
    assert.equal((await row(id)).status, 'CONFIRMED');
    assert.deepEqual(await refunds(id), []);
    assert.deepEqual(await denied(), [{ user_id: OTHER.id }, { user_id: OTHER.id }]);
  });

  test('[Sec] an unknown or malformed booking ID is the same 403', async () => {
    const me = await signedIn();
    await me.get('/bookings/99999999-9999-4999-8999-999999999999/cancel').expect(403);
    await me.get('/bookings/not-an-id/cancel').expect(403);
  });

  test('[Sec] a form cannot choose the refund: extra fields are ignored', async () => {
    const id = await book();
    await pressCancel(await signedIn(), id, { refundPercent: 1000, amountPence: 999999 });
    assert.deepEqual(await refunds(id), [{ status: 'SUCCEEDED', amount_pence: 600 }]);
  });

  test('NFR-SEC-08 [Sec]: no CSRF token, no cancellation', async () => {
    const id = await book();
    await (await signedIn()).post(`/bookings/${id}/cancel`, {}).expect(403);
    assert.equal((await row(id)).status, 'CONFIRMED');
  });

  test('NFR-SEC-01 [Sec]: customers only, on the customer portal', async () => {
    const id = await book();
    await assert.rejects(cancelOwnBooking({ id: ME.id, role: 'TECHNICIAN' }, id), ForbiddenError);
    await assert.rejects(cancelOwnBooking(ADMIN, id), ForbiddenError);
    const signedOut = await request(app).get(`/bookings/${id}/cancel`).set('Host', HOST);
    assert.equal(signedOut.status, 302);
    assert.match(signedOut.headers.location, /^\/login\?next=/);
    const staff = request.agent(app);
    await signInAs(staff, ADMIN);
    // requirePortal('APP'): the page does not exist on the staff portal.
    await staff.get(`/bookings/${id}/cancel`).set('Host', 'staff.localhost').expect(404);
    assert.equal((await row(id)).status, 'CONFIRMED');
  });

  test('MS-BK-05 [Sec], BR-17: two cancels at once give one refund and one 409', async () => {
    const id = await book();
    const options = { paymentDeps: { gateway, tokenCrypto } };
    const results = await Promise.allSettled([
      cancelOwnBooking(ME, id, options),
      cancelOwnBooking(ME, id, options),
    ]);
    assert.deepEqual(results.map((r) => r.status).sort(), ['fulfilled', 'rejected']);
    assert.ok(results.find((r) => r.status === 'rejected').reason instanceof ConflictError);
    assert.equal(gateway.refunds.length, 1);
    assert.equal((await refunds(id)).length, 1);
  });

  test('MS-BK-05 [Sec]: replaying the request later is a 409 that shows the refund', async () => {
    const id = await book();
    const me = await signedIn();
    const token = csrfFrom((await me.get(`/bookings/${id}/cancel`)).text);
    await me.post(`/bookings/${id}/cancel`, { _csrf: token }).expect(303);
    const again = await me.post(`/bookings/${id}/cancel`, { _csrf: token }).expect(409);
    assert.match(again.text, /has been refunded in full/);
    assert.equal(gateway.refunds.length, 1);
  });

  test('BR-23: every other status is refused and unchanged', async () => {
    for (const status of [
      'PENDING_PAYMENT',
      'COMPLETED',
      'NO_SHOW',
      'CANCELLED_ADMIN',
      'EXPIRED',
      'UNRESOLVED',
    ]) {
      const id = await book({ status });
      await assert.rejects(cancelOwnBooking(ME, id), /not_cancellable/, status);
      assert.equal((await row(id)).status, status);
      const page = await (await signedIn()).get(`/bookings/${id}/cancel`).expect(200);
      assert.match(page.text, /cannot be cancelled/);
      assert.doesNotMatch(page.text, FORM);
    }
    assert.deepEqual(gateway.refunds, []);
  });

  test('no paid deposit: nothing changes, because the promised refund could not be made', async () => {
    const id = await book({ deposit: false });
    await assert.rejects(cancelOwnBooking(ME, id), /no paid deposit/);
    assert.equal((await row(id)).status, 'CONFIRMED');
    assert.deepEqual(await audits(id), []);
  });

  test('W-14 links to W-17', async () => {
    const id = await book();
    const page = await (await signedIn()).get(`/book/hold/${id}`).expect(200);
    assert.match(page.text, new RegExp(`href="/bookings/${id}/cancel"`));
  });
});

describe('T-53 / US-BK-05: cancel when the garage cannot serve me', () => {
  test('US-BK-05 AC1, TR-09: a flagged booking inside the window is cancelled and refunded', async () => {
    const id = await book({ status: 'REASSIGNMENT_REQUIRED' });
    assert.equal((await pressCancel(await signedIn(), id)).status, 303);
    assert.equal((await row(id)).status, 'CUSTOMER_CANCELLED');
    assert.deepEqual(await refunds(id), [{ status: 'SUCCEEDED', amount_pence: 600 }]);
    assert.equal((await audits(id))[0].from_state, 'REASSIGNMENT_REQUIRED');
  });

  test('US-BK-05 AC1, BR-25: after the window, a flagged booking shows the garage contact details', async () => {
    const id = await book({ status: 'REASSIGNMENT_REQUIRED', minutesAgo: 180 });
    const page = await (await signedIn()).get(`/bookings/${id}/cancel`).expect(200);
    assert.match(page.text, /garage@test\.invalid/);
    assert.doesNotMatch(page.text, FORM);
    await assert.rejects(cancelOwnBooking(ME, id), /window_closed/);
  });
});
