// T-41, US-BK-03: paying the deposit (W-13, W-14; F/C-1) through the real app, with a fake
// gateway passed to createApp. As in checkout-hold.test.js, every table is an empty
// temporary copy (search_path=pg_temp), so each test sees exactly the garage it sets up.
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { after, before, beforeEach, describe, test } from 'node:test';
import request from 'supertest';

const url = new URL(process.env.DATABASE_URL);
assert.equal(url.pathname, '/garage_test', 'Run against garage_test only');
url.searchParams.set('options', '-c search_path=pg_temp');

process.env.DATABASE_URL = url.toString();
process.env.APP_BASE_URL = 'http://app.localhost';
process.env.STAFF_BASE_URL = 'http://staff.localhost';
process.env.SESSION_SECRET ??= 'test-only-session-value';
process.env.NODE_ENV = 'development';
process.env.DEV_SIGN_IN_ENABLED = 'true';
delete process.env.HOLD_SERVER_SECONDS;
delete process.env.HOLD_TIMER_SECONDS;

const { pool } = await import('../../../shared/db.js');
const { createApp } = await import('../../../app.js');
const { AUTH_FIXTURES } = await import('../../../shared/auth-fixtures.js');
const { createTokenCrypto } = await import('../../payments/crypto.js');
const { GatewayError } = await import('../../payments/gateway-client.js');

pool.options.max = 1;
pool.options.idleTimeoutMillis = 0;

const HOST = 'app.localhost';
const ME = AUTH_FIXTURES.CUSTOMER.id;
const OTHER = '00000000-0000-4000-8000-0000000041c2';
const TECH = '00000000-0000-4000-8000-0000000041f1';
const SERVICE = '11111111-1111-4111-8111-1111111141a1';
const MY_CAR = '33333333-3333-4333-8333-3333333341a1';
const GOOD_SIG = 'a'.repeat(64);
const tokenCrypto = createTokenCrypto({ tokenEncryptionKey: 'cd'.repeat(32) });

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

before(async () => {
  const { rows } = await pool.query(`SELECT current_setting('search_path') AS path`);
  assert.equal(rows[0].path, 'pg_temp');
  for (const table of TABLES) {
    await pool.query(`CREATE TEMP TABLE ${table} (LIKE public.${table} INCLUDING ALL)`);
  }
  await pool.query(`
    CREATE TEMP TABLE service_type (LIKE public.service_type INCLUDING DEFAULTS INCLUDING CONSTRAINTS);
    ALTER TABLE pg_temp.service_type ADD PRIMARY KEY (id);
    CREATE TEMP SEQUENCE invoice_number_seq;
    CREATE TEMP SEQUENCE credit_note_number_seq;
  `);
});

after(() => pool.end());

/**
 * A fake gateway with the real one's shape: one card page per booking (same key, same
 * session), whose outcome the test sets. Only GOOD_SIG passes the return check.
 */
function fakeGateway() {
  const sessions = new Map();
  const gateway = {
    outcome: 'SUCCEEDED',
    down: { create: false, read: false },
    created: [],
    verifyReturn: ({ signature }) => signature === GOOD_SIG,
    async createCheckoutSession(input) {
      gateway.created.push(input);
      if (gateway.down.create) throw new GatewayError('GATEWAY_TIMEOUT');
      if (!sessions.has(input.bookingId)) {
        sessions.set(input.bookingId, {
          id: `cs_${input.bookingId.slice(0, 8)}x`,
          reference: input.reference,
          amountPence: input.amountPence,
        });
      }
      const s = sessions.get(input.bookingId);
      return { ...s, url: `http://pay.localhost:4000/pay/${s.id}` };
    },
    async getCheckoutSession(id) {
      if (gateway.down.read) throw new GatewayError('GATEWAY_TIMEOUT');
      const s = [...sessions.values()].find((x) => x.id === id);
      return {
        ...s,
        status: gateway.outcome,
        chargeRef: `ch_${s.id.slice(3)}`,
        token: 'tok_never_shown_1234',
      };
    },
  };
  return gateway;
}

let gateway;
let app;
beforeEach(async () => {
  await pool.query(`TRUNCATE ${[...TABLES, 'service_type'].map((t) => `pg_temp.${t}`).join(', ')}`);
  await pool.query(
    `INSERT INTO garage_config (time_zone, operating_days, opening_time, closing_time,
       horizon_days, deposit_percent, self_cancel_minutes, max_active_bookings,
       max_checkout_holds, no_show_grace_minutes)
     VALUES ('Europe/London', 'MON-FRI', '09:00', '12:00', 60, 10, 120, 2, 1, 30)`,
  );
  await pool.query('INSERT INTO bay (bay_number) VALUES (1)');
  await pool.query(
    `INSERT INTO app_user (id, email, role, status, email_verified_at) VALUES
       ($1, 'me@test.invalid', 'CUSTOMER', 'ACTIVE', now()),
       ($2, 'other@test.invalid', 'CUSTOMER', 'ACTIVE', now()),
       ($3, 'tech@test.invalid', 'TECHNICIAN', 'ACTIVE', now())`,
    [ME, OTHER, TECH],
  );
  await pool.query(
    `INSERT INTO customer_profile (user_id, full_name, phone_number) VALUES
       ($1, 'Mae Customer', '+447700900010'), ($2, 'Otto Other', '+447700900011')`,
    [ME, OTHER],
  );
  await pool.query(`INSERT INTO staff_profile (user_id, full_name) VALUES ($1, 'Tech One')`, [
    TECH,
  ]);
  await pool.query(
    `INSERT INTO service_type (id, name, duration_minutes, price_pence, is_active)
     VALUES ($1, 'Full service', 60, 6000, true)`,
    [SERVICE],
  );
  await pool.query(
    `INSERT INTO vehicle (id, owner_id, registration_number, make, model, manufacture_year, fuel_type)
     VALUES ($1, $2, 'T41 MYC', 'Ford', 'Focus', 2020, 'PETROL')`,
    [MY_CAR, ME],
  );
  gateway = fakeGateway();
  app = createApp({ paymentDeps: { gateway, tokenCrypto } });
});

function csrfFrom(html) {
  return html.match(/name="_csrf" value="([^"]+)"/)?.[1];
}

async function signedIn() {
  const agent = request.agent(app);
  const form = await agent.get('/__dev/sign-in').set('Host', HOST).expect(200);
  await agent
    .post('/__dev/sign-in')
    .set('Host', HOST)
    .type('form')
    .send({ _csrf: csrfFrom(form.text), role: 'CUSTOMER' })
    .expect(302);
  const me = {
    get: (path) => agent.get(path).set('Host', HOST),
    post: (path, body) => agent.post(path).set('Host', HOST).type('form').send(body),
  };
  me.token = csrfFrom((await me.get('/book').expect(200)).text);
  return me;
}

async function weekday() {
  const { rows } = await pool.query(
    `SELECT to_char(d, 'YYYY-MM-DD') AS day
     FROM generate_series((now() AT TIME ZONE 'Europe/London')::date + 1,
                          (now() AT TIME ZONE 'Europe/London')::date + 7, interval '1 day') AS d
     WHERE EXTRACT(ISODOW FROM d) <= 5 ORDER BY d LIMIT 1`,
  );
  return rows[0].day;
}

/** Signed in, holding 09:00 on the next weekday. */
async function holding() {
  const me = await signedIn();
  const day = await weekday();
  const res = await me
    .post('/book/hold', {
      _csrf: me.token,
      vehicleId: MY_CAR,
      serviceId: SERVICE,
      day,
      time: '09:00',
    })
    .expect(303);
  const id = res.headers.location.split('/').pop();
  return { me, id, day };
}

const pay = (me, id, body = {}) =>
  me.post(`/book/hold/${id}/pay`, {
    _csrf: me.token,
    billingAddress: '1 High Street, Leeds LS1 1AA',
    ...body,
  });

const comeBack = (me, id, { status = 'succeeded', sig = GOOD_SIG } = {}) =>
  me.get(`/book/hold/${id}/return?session=cs_${id.slice(0, 8)}x&status=${status}&ts=1&sig=${sig}`);

async function booking(id) {
  const { rows } = await pool.query(
    `SELECT status, balance_status, confirmed_at, expires_at FROM booking WHERE id = $1`,
    [id],
  );
  return rows[0];
}

async function deposits() {
  const { rows } = await pool.query(
    `SELECT status, amount_pence FROM payment_transaction WHERE type = 'DEPOSIT'`,
  );
  return rows;
}

describe('T-41 / US-BK-03: paying the deposit', () => {
  test('US-BK-03 AC1: a paid deposit confirms the booking (TR-02) and issues the invoice', async () => {
    const { me, id } = await holding();

    const sent = await pay(me, id).expect(303);
    assert.match(sent.headers.location, /^http:\/\/pay\.localhost:4000\/pay\//, 'to the card page');
    assert.equal(gateway.created[0].returnUrl, `http://app.localhost/book/hold/${id}/return`);
    assert.deepEqual(await deposits(), [{ status: 'PENDING', amount_pence: 600 }]);

    const back = await comeBack(me, id).expect(303);
    assert.equal(back.headers.location, `/book/hold/${id}`);

    const b = await booking(id);
    assert.equal(b.status, 'CONFIRMED');
    assert.equal(b.balance_status, 'DEPOSIT_PAID');
    assert.ok(b.confirmed_at);
    assert.equal(b.expires_at, null);
    assert.deepEqual(await deposits(), [{ status: 'SUCCEEDED', amount_pence: 600 }]);

    const { rows: invoices } = await pool.query(
      `SELECT invoice_number, customer_name_snapshot, billing_address_snapshot,
              registration_snapshot, amount_pence FROM invoice`,
    );
    assert.equal(invoices.length, 1);
    assert.match(invoices[0].invoice_number, /^INV-\d{6}$/);
    assert.equal(invoices[0].customer_name_snapshot, 'Mae Customer');
    assert.equal(invoices[0].billing_address_snapshot, '1 High Street, Leeds LS1 1AA');
    assert.equal(invoices[0].registration_snapshot, 'T41 MYC');

    const page = (await me.get(back.headers.location).expect(200)).text;
    assert.match(page, /Your booking is confirmed/);
    assert.match(page, new RegExp(invoices[0].invoice_number));
    assert.match(page, /cancel free of charge until/);
    assert.equal(page.includes('tok_never_shown'), false, 'BR-22: the token is never shown');

    const { rows: audits } = await pool.query(
      `SELECT action FROM audit_event WHERE entity_id = $1 AND action = 'BOOKING_CONFIRMED'`,
      [id],
    );
    assert.equal(audits.length, 1);
  });

  test('BR-48: the billing address is required, and saved for next time', async () => {
    const { me, id } = await holding();
    const refused = await pay(me, id, { billingAddress: '   ' }).expect(400);
    assert.match(refused.text, /Enter your billing address/);
    assert.deepEqual(await deposits(), []);
    assert.equal(gateway.created.length, 0);

    await pay(me, id).expect(303);
    const { rows } = await pool.query(
      `SELECT billing_address FROM customer_profile WHERE user_id = $1`,
      [ME],
    );
    assert.equal(rows[0].billing_address, '1 High Street, Leeds LS1 1AA');
  });

  test('BR-48: a saved billing address is filled in on the next checkout', async () => {
    await pool.query(
      `UPDATE customer_profile SET billing_address = '9 Old Road' WHERE user_id = $1`,
      [ME],
    );
    const { me, id } = await holding();
    const page = (await me.get(`/book/hold/${id}`).expect(200)).text;
    assert.match(page, />9 Old Road<\/textarea>/);
  });

  test('US-BK-03 AC4 [Sec], BR-13: an amount in the form is ignored; the server charges 600p', async () => {
    const { me, id } = await holding();
    await pay(me, id, { amountPence: '1', depositPence: '1', pricePence: '1' }).expect(303);
    assert.equal(gateway.created[0].amountPence, 600);
    assert.deepEqual(await deposits(), [{ status: 'PENDING', amount_pence: 600 }]);
  });

  test('US-BK-03 AC5 [Sec], BR-17: pressing Pay twice gives one deposit and the same card page', async () => {
    const { me, id } = await holding();
    const first = await pay(me, id).expect(303);
    const second = await pay(me, id).expect(303);
    assert.equal(second.headers.location, first.headers.location);
    assert.equal((await deposits()).length, 1);
    assert.deepEqual(
      gateway.created.map((c) => c.bookingId),
      [id, id],
      'both calls carry the same booking, so the same idempotency key',
    );
  });

  test('BR-15: a hold that has lapsed is not sent to the gateway; nothing is charged', async () => {
    const { me, id } = await holding();
    await pool.query(`UPDATE booking SET expires_at = now() - interval '1 second' WHERE id = $1`, [
      id,
    ]);
    const res = await pay(me, id).expect(303);
    assert.equal(res.headers.location, `/book/hold/${id}`);
    assert.deepEqual(await deposits(), []);
    assert.equal(gateway.created.length, 0);
    assert.match((await me.get(res.headers.location).expect(200)).text, /Your checkout has ended/);
  });

  test('a gateway that cannot be reached at Pay: nothing charged, try again, the same deposit', async () => {
    const { me, id } = await holding();
    gateway.down.create = true;
    const res = await pay(me, id).expect(503);
    assert.match(res.text, /could not reach the payment provider/);
    gateway.down.create = false;
    await pay(me, id).expect(303);
    assert.equal((await deposits()).length, 1);
  });
});

describe('T-41 / US-BK-03 AC2, AC3: when it does not simply succeed', () => {
  for (const [outcome, status] of [
    ['FAILED', 'failed'],
    ['CANCELLED', 'cancelled'],
    ['EXPIRED', 'expired'],
  ]) {
    test(`US-BK-03 AC2, EC-38: ${outcome} on the card page releases the slot (TR-03)`, async () => {
      const { me, id } = await holding();
      await pay(me, id).expect(303);
      gateway.outcome = outcome;
      await comeBack(me, id, { status }).expect(303);

      assert.equal((await booking(id)).status, 'EXPIRED');
      assert.deepEqual(await deposits(), [{ status: 'FAILED', amount_pence: 600 }]);
      const page = (await me.get(`/book/hold/${id}`).expect(200)).text;
      assert.match(page, /payment did not go through/);
      assert.doesNotMatch(page, /\/pay"/, 'no Pay button');
    });
  }

  test('US-BK-03 AC3, F/C-6.2: paid after the hold lapsed: the payment is kept and the booking left for T-42', async () => {
    const { me, id } = await holding();
    await pay(me, id).expect(303);
    await pool.query(`UPDATE booking SET expires_at = now() - interval '1 second' WHERE id = $1`, [
      id,
    ]);
    await comeBack(me, id).expect(303);

    assert.equal((await booking(id)).status, 'PENDING_PAYMENT');
    assert.deepEqual(await deposits(), [{ status: 'SUCCEEDED', amount_pence: 600 }]);
    const { rows } = await pool.query(`SELECT count(*)::int AS n FROM invoice`);
    assert.equal(rows[0].n, 0, 'T-42 issues the invoice, or refunds');
    assert.match((await me.get(`/book/hold/${id}`).expect(200)).text, /received your payment/);
  });

  test('BR-32: paid, but the technician became unavailable: left for T-42, not confirmed', async () => {
    const { me, id, day } = await holding();
    await pay(me, id).expect(303);
    await pool.query(
      `INSERT INTO technician_unavailability (technician_id, start_at, end_at, category, created_by)
       VALUES ($1, ($2::date + time '08:00') AT TIME ZONE 'Europe/London',
                   ($2::date + time '12:00') AT TIME ZONE 'Europe/London', 'LEAVE', $1)`,
      [TECH, day],
    );
    await comeBack(me, id).expect(303);
    assert.equal((await booking(id)).status, 'PENDING_PAYMENT');
    assert.deepEqual(await deposits(), [{ status: 'SUCCEEDED', amount_pence: 600 }]);
  });

  test('F/C-8: the gateway cannot be asked on return: the payment is "being confirmed", and Cancel is refused', async () => {
    const { me, id } = await holding();
    await pay(me, id).expect(303);
    gateway.down.read = true;
    await comeBack(me, id).expect(303);

    assert.equal((await booking(id)).status, 'PENDING_PAYMENT');
    assert.deepEqual(await deposits(), [{ status: 'PENDING', amount_pence: 600 }]);
    const page = (await me.get(`/book/hold/${id}`).expect(200)).text;
    assert.match(page, /confirming your payment/);
    assert.doesNotMatch(page, /\/cancel"/);
    await me.post(`/book/hold/${id}/cancel`, { _csrf: me.token }).expect(409);
  });

  test('BR-17: coming back twice changes nothing the second time', async () => {
    const { me, id } = await holding();
    await pay(me, id).expect(303);
    await comeBack(me, id).expect(303);
    await comeBack(me, id).expect(303);
    assert.equal((await booking(id)).status, 'CONFIRMED');
    const { rows } = await pool.query(`SELECT count(*)::int AS n FROM invoice`);
    assert.equal(rows[0].n, 1);
  });
});

describe('T-41: who may pay, and how', () => {
  test('US-BK-03 [Sec]: a forged return signature gets a 403 and changes nothing', async () => {
    const { me, id } = await holding();
    await pay(me, id).expect(303);
    await comeBack(me, id, { sig: 'b'.repeat(64) }).expect(403);
    await me.get(`/book/hold/${id}/return?session=x&status=succeeded&ts=1&sig=zz`).expect(403);
    assert.equal((await booking(id)).status, 'PENDING_PAYMENT');
    assert.deepEqual(await deposits(), [{ status: 'PENDING', amount_pence: 600 }]);
  });

  test("US-BK-03 [Sec]: someone else's booking: Pay and the return get a 403", async () => {
    const me = await signedIn();
    const theirs = randomUUID();
    await pool.query(
      `INSERT INTO booking (id, customer_id, vehicle_id, created_by, service_type_id,
         service_name_snapshot, duration_minutes_snapshot, price_pence_snapshot, deposit_pence,
         balance_pence, registration_snapshot, day, start_at, end_at, bay_number, technician_id,
         status, expires_at)
       VALUES ($1, $2, $3, $2, $4, 'Full service', 60, 6000, 600, 5400, 'THEIRS', '2099-01-05',
         '2099-01-05T09:00:00Z', '2099-01-05T10:00:00Z', 1, $5, 'PENDING_PAYMENT', now() + interval '5 minutes')`,
      [theirs, OTHER, randomUUID(), SERVICE, TECH],
    );
    await pay(me, theirs).expect(403);
    await comeBack(me, theirs).expect(403);
    assert.deepEqual(await deposits(), []);
  });

  test('NFR-SEC-08 [Sec]: Pay without the CSRF token is refused', async () => {
    const { me, id } = await holding();
    await me.post(`/book/hold/${id}/pay`, { billingAddress: '1 High Street' }).expect(403);
    assert.deepEqual(await deposits(), []);
  });

  test('AD-10: the 6th Pay attempt within 10 minutes gets a 429', async () => {
    const { me, id } = await holding();
    for (let i = 0; i < 5; i += 1) await pay(me, id).expect(303);
    await pay(me, id).expect(429);
  });
});
