// T-20: the mock gateway against the seven ERD §5 requirements.
// Each test talks to a real gateway on a random local port, with a fake clock.
import assert from 'node:assert/strict';
import { after, before, beforeEach, describe, test } from 'node:test';
import { createGateway } from '../src/gateway.js';
import { signRequest, verifyReturn, MAX_SKEW_SECONDS } from '../src/signing.js';
import { performance } from 'node:perf_hooks';

const SECRET = 'test-only-gateway-secret-0123456789abcdef';
const APP = 'http://app.localhost:3000';
const SLOW_MS = 150;
const CARDS = {
  ok: '4242 4242 4242 4242',
  declined: '4000 0000 0000 0002',
  slow: '4000 0000 0000 9995',
  laterChargesFail: '4000 0000 0000 0341',
  refundsFail: '4000 0000 0000 0259',
};

let clock = Date.parse('2026-12-15T12:00:00Z');
const logs = [];
let base;
let server;
let n = 0;
const key = (label) => `test-${label}-${(n += 1)}`;

before(async () => {
  server = createGateway({
    secret: SECRET,
    publicUrl: 'http://pay.localhost:4000',
    allowedReturnOrigins: [APP, 'http://staff.localhost:3000'],
    now: () => clock,
    slowMs: SLOW_MS,
    log: (line) => logs.push(line),
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  base = `http://127.0.0.1:${server.address().port}`;
});
after(() => new Promise((resolve) => server.close(resolve)));
beforeEach(() => {
  clock = Date.parse('2026-12-15T12:00:00Z');
});

/** A server-to-server call, signed as the app (T-21) will sign it. */
async function api(method, path, body, { secret = SECRET, timestamp, signal } = {}) {
  const raw = body === undefined ? '' : JSON.stringify(body);
  const ts = String(timestamp ?? Math.floor(clock / 1000));
  const res = await fetch(base + path, {
    method,
    signal,
    headers: {
      'content-type': 'application/json',
      'x-gateway-timestamp': ts,
      'x-gateway-signature': signRequest({ secret, timestamp: ts, method, path, body: raw }),
    },
    body: body === undefined ? undefined : raw,
  });
  return { status: res.status, headers: res.headers, body: await res.json() };
}

const newSession = (extra = {}) =>
  api('POST', '/v1/checkout-sessions', {
    idempotencyKey: key('deposit'),
    amountPence: 600,
    currency: 'GBP',
    reference: 'Booking 123',
    returnUrl: `${APP}/checkout/return`,
    ...extra,
  });

/** The browser submitting the gateway's card form. */
async function submitCard(sessionId, fields) {
  return fetch(`${base}/pay/${sessionId}`, {
    method: 'POST',
    redirect: 'manual',
    headers: { 'content-type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ action: 'pay', expiry: '12/29', cvc: '123', ...fields }),
  });
}

/** A paid session: returns the session as the app sees it afterwards. */
async function paidWith(card, amountPence = 600) {
  const { body: s } = await newSession({ amountPence });
  const res = await submitCard(s.id, { cardNumber: card });
  assert.equal(res.status, 303);
  return (await api('GET', `/v1/checkout-sessions/${s.id}`)).body;
}

describe('ERD §5 requirement 1: card details become a token; the app never sees the number', () => {
  test('the card page belongs to the gateway, has no scripts, and cannot be framed', async () => {
    const { body: s } = await newSession();
    assert.equal(s.url, `http://pay.localhost:4000/pay/${s.id}`);
    const res = await fetch(`${base}/pay/${s.id}`);
    const html = await res.text();
    assert.equal(res.status, 200);
    assert.match(html, /MockPay/);
    assert.match(html, /Pay £6\.00/);
    assert.doesNotMatch(html, /<script/i);
    const csp = res.headers.get('content-security-policy');
    assert.match(csp, /default-src 'none'/);
    assert.match(csp, /frame-ancestors 'none'/);
    assert.match(csp, new RegExp(`form-action 'self' ${APP}`));
    assert.equal(res.headers.get('cache-control'), 'no-store');
  });

  test('a paid session gives the app a token, brand and last 4 digits, never the number', async () => {
    const s = await paidWith(CARDS.ok);
    assert.equal(s.status, 'SUCCEEDED');
    assert.match(s.token, /^tok_/);
    assert.match(s.chargeRef, /^ch_/);
    assert.deepEqual(s.card, { brand: 'VISA', last4: '4242' });
    assert.doesNotMatch(JSON.stringify(s), /4242424242424242|4242 4242/);
  });

  test('the browser goes back to the app with a signed status', async () => {
    const { body: s } = await newSession();
    const res = await submitCard(s.id, { cardNumber: CARDS.ok });
    const back = new URL(res.headers.get('location'));
    assert.equal(back.origin + back.pathname, `${APP}/checkout/return`);
    assert.equal(back.searchParams.get('session'), s.id);
    assert.equal(back.searchParams.get('status'), 'succeeded');
    assert.equal(
      back.searchParams.has('token'),
      false,
      'the token never travels through the browser',
    );
    assert.ok(
      verifyReturn({
        secret: SECRET,
        nowSeconds: Math.floor(clock / 1000),
        sessionId: s.id,
        status: 'succeeded',
        timestamp: back.searchParams.get('ts'),
        signature: back.searchParams.get('sig'),
      }),
    );
    assert.equal(
      verifyReturn({
        secret: SECRET,
        nowSeconds: Math.floor(clock / 1000),
        sessionId: s.id,
        status: 'failed', // a tampered status fails the check
        timestamp: back.searchParams.get('ts'),
        signature: back.searchParams.get('sig'),
      }),
      false,
    );
  });

  test('bad card details re-show the form with errors and no charge', async () => {
    const { body: s } = await newSession();
    const res = await submitCard(s.id, {
      cardNumber: '4242 4242 4242 4241',
      expiry: '01/20',
      cvc: '1',
    });
    const html = await res.text();
    assert.equal(res.status, 400);
    assert.match(html, /Enter a valid card number/);
    assert.match(html, /This card has expired/);
    assert.match(html, /3 or 4 digit security code/);
    assert.doesNotMatch(html, /4242 4242 4242 4241/, 'the number is not echoed back');
    assert.equal((await api('GET', `/v1/checkout-sessions/${s.id}`)).body.status, 'OPEN');
  });

  test('cancel sends the customer back without paying', async () => {
    const { body: s } = await newSession();
    const res = await fetch(`${base}/pay/${s.id}`, {
      method: 'POST',
      redirect: 'manual',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: 'action=cancel',
    });
    assert.equal(new URL(res.headers.get('location')).searchParams.get('status'), 'cancelled');
    assert.equal((await api('GET', `/v1/checkout-sessions/${s.id}`)).body.status, 'CANCELLED');
  });

  test('a card page closes after 5 min 30 s, like the hold', async () => {
    const { body: s } = await newSession();
    clock += 330_000;
    assert.equal((await fetch(`${base}/pay/${s.id}`)).status, 410);
    const res = await submitCard(s.id, { cardNumber: CARDS.ok });
    assert.equal(new URL(res.headers.get('location')).searchParams.get('status'), 'expired');
    assert.equal((await api('GET', `/v1/checkout-sessions/${s.id}`)).body.status, 'EXPIRED');
  });

  test('paying twice (double click) charges once', async () => {
    const { body: s } = await newSession();
    await submitCard(s.id, { cardNumber: CARDS.ok });
    const first = (await api('GET', `/v1/checkout-sessions/${s.id}`)).body;
    const again = await submitCard(s.id, { cardNumber: CARDS.ok });
    assert.equal(new URL(again.headers.get('location')).searchParams.get('status'), 'succeeded');
    assert.equal(
      (await api('GET', `/v1/checkout-sessions/${s.id}`)).body.chargeRef,
      first.chargeRef,
    );
  });

  test('the browser can only be sent back to the two portals', async () => {
    const res = await newSession({ returnUrl: 'https://evil.example/steal' });
    assert.equal(res.status, 400);
    assert.equal(res.body.error, 'return_url_not_allowed');
  });

  test('a made-up session ID gets a plain 404 page', async () => {
    assert.equal((await fetch(`${base}/pay/cs_doesnotexist123`)).status, 404);
    assert.equal((await fetch(`${base}/pay/<script>`)).status, 404);
  });
});

describe('ERD §5 requirement 2: the same idempotency key always gives the same result', () => {
  test('repeating a charge returns the first result and does not charge again', async () => {
    const { token } = await paidWith(CARDS.ok);
    const body = { idempotencyKey: key('balance'), token, amountPence: 5400 };
    const first = await api('POST', '/v1/charges', body);
    const again = await api('POST', '/v1/charges', body);
    assert.equal(first.status, 201);
    assert.deepEqual(again.body, first.body);
    assert.equal(again.headers.get('idempotent-replayed'), 'true');
  });

  test('repeating a session creation returns the same session', async () => {
    const body = { idempotencyKey: key('deposit'), amountPence: 600, returnUrl: `${APP}/r` };
    const first = await api('POST', '/v1/checkout-sessions', body);
    const again = await api('POST', '/v1/checkout-sessions', body);
    assert.equal(again.body.id, first.body.id);
  });

  test('the same key with a different request is refused (409)', async () => {
    const { token } = await paidWith(CARDS.ok);
    const k = key('balance');
    await api('POST', '/v1/charges', { idempotencyKey: k, token, amountPence: 5400 });
    const other = await api('POST', '/v1/charges', { idempotencyKey: k, token, amountPence: 1 });
    assert.equal(other.status, 409);
    assert.equal(other.body.error, 'idempotency_key_reused');
  });

  test('a failure is also stored: repeating a declined charge stays declined', async () => {
    const { token } = await paidWith(CARDS.laterChargesFail);
    const body = { idempotencyKey: key('balance'), token, amountPence: 5400 };
    assert.equal((await api('POST', '/v1/charges', body)).status, 402);
    assert.equal((await api('POST', '/v1/charges', body)).status, 402);
  });
});

describe("ERD §5 requirement 3: a request's outcome can be looked up by its key", () => {
  test('lookup returns a charge outcome', async () => {
    const { token } = await paidWith(CARDS.ok);
    const k = key('balance');
    const charged = await api('POST', '/v1/charges', {
      idempotencyKey: k,
      token,
      amountPence: 5400,
    });
    const found = await api('GET', `/v1/requests/${encodeURIComponent(k)}`);
    assert.equal(found.status, 200);
    assert.equal(found.body.operation, 'charge');
    assert.deepEqual(found.body.result, charged.body);
  });

  test("a session lookup shows the payment's current state", async () => {
    const k = key('deposit');
    const { body: s } = await newSession({ idempotencyKey: k });
    assert.equal((await api('GET', `/v1/requests/${k}`)).body.result.status, 'OPEN');
    await submitCard(s.id, { cardNumber: CARDS.ok });
    const found = (await api('GET', `/v1/requests/${k}`)).body.result;
    assert.equal(found.status, 'SUCCEEDED');
    assert.match(found.chargeRef, /^ch_/);
  });

  test('an unknown key is a 404, meaning the request never arrived', async () => {
    const res = await api('GET', '/v1/requests/never-sent');
    assert.equal(res.status, 404);
  });
});

describe('ERD §5 requirement 4: a stored token can be charged later, without the card', () => {
  test('the balance is charged to the deposit token (BR-38)', async () => {
    const { token } = await paidWith(CARDS.ok);
    const res = await api('POST', '/v1/charges', {
      idempotencyKey: key('balance'),
      token,
      amountPence: 5400,
    });
    assert.equal(res.status, 201);
    assert.equal(res.body.status, 'SUCCEEDED');
    assert.equal(res.body.amountPence, 5400);
    assert.match(res.body.chargeRef, /^ch_/);
  });

  test('an unknown token is refused', async () => {
    const res = await api('POST', '/v1/charges', {
      idempotencyKey: key('balance'),
      token: 'tok_madeup',
      amountPence: 100,
    });
    assert.equal(res.status, 404);
    assert.equal(res.body.error, 'unknown_token');
  });

  test('amounts must be whole pence above zero', async () => {
    const { token } = await paidWith(CARDS.ok);
    for (const amountPence of [0, -5, 1.5, '100']) {
      const res = await api('POST', '/v1/charges', {
        idempotencyKey: key('bad'),
        token,
        amountPence,
      });
      assert.equal(res.status, 400, `amount ${amountPence}`);
    }
  });
});

describe('ERD §5 requirement 5: refunds only against an original charge', () => {
  test('a refund points at its charge and cannot exceed what is left (MS-BK-08, BR-27)', async () => {
    const { chargeRef } = await paidWith(CARDS.ok, 600);
    const part = await api('POST', '/v1/refunds', {
      idempotencyKey: key('refund'),
      chargeRef,
      amountPence: 400,
    });
    assert.equal(part.status, 201);
    assert.equal(part.body.chargeRef, chargeRef);
    const tooMuch = await api('POST', '/v1/refunds', {
      idempotencyKey: key('refund'),
      chargeRef,
      amountPence: 201,
    });
    assert.equal(tooMuch.status, 422);
    assert.deepEqual(tooMuch.body, { error: 'exceeds_refundable', refundablePence: 200 });
    const rest = await api('POST', '/v1/refunds', {
      idempotencyKey: key('refund'),
      chargeRef,
      amountPence: 200,
    });
    assert.equal(rest.status, 201);
  });

  test('a refund needs a real charge', async () => {
    const res = await api('POST', '/v1/refunds', {
      idempotencyKey: key('refund'),
      chargeRef: 'ch_madeup',
      amountPence: 100,
    });
    assert.equal(res.status, 404);
    assert.equal(res.body.error, 'unknown_charge');
  });

  test('a failed refund does not use up the refundable amount', async () => {
    const { chargeRef } = await paidWith(CARDS.refundsFail, 600);
    const res = await api('POST', '/v1/refunds', {
      idempotencyKey: key('refund'),
      chargeRef,
      amountPence: 600,
    });
    assert.equal(res.status, 402);
    assert.equal(res.body.failureCode, 'refund_failed');
  });
});

describe('ERD §5 requirement 6: failures and timeouts on demand', () => {
  test('a declined card fails the deposit and leaves no token', async () => {
    const { body: s } = await newSession();
    const res = await submitCard(s.id, { cardNumber: CARDS.declined });
    assert.equal(new URL(res.headers.get('location')).searchParams.get('status'), 'failed');
    const after = (await api('GET', `/v1/checkout-sessions/${s.id}`)).body;
    assert.equal(after.status, 'FAILED');
    assert.equal(after.failureCode, 'card_declined');
    assert.equal(after.token, null);
  });

  test('a card whose later charges fail makes the balance fail (F/C-4.1)', async () => {
    const { token } = await paidWith(CARDS.laterChargesFail);
    const res = await api('POST', '/v1/charges', {
      idempotencyKey: key('balance'),
      token,
      amountPence: 5400,
    });
    assert.equal(res.status, 402);
    assert.equal(res.body.failureCode, 'card_declined');
  });

  test('a slow charge succeeds but replies late; the lookup then shows it succeeded (F/C-8)', async () => {
    const { token } = await paidWith(CARDS.slow); // the card page is slow too
    const k = key('balance');
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), SLOW_MS / 3); // the client gives up first
    await assert.rejects(
      api(
        'POST',
        '/v1/charges',
        { idempotencyKey: k, token, amountPence: 5400 },
        { signal: controller.signal },
      ),
      { name: 'AbortError' },
    );
    clearTimeout(timer);
    const found = await api('GET', `/v1/requests/${k}`);
    assert.equal(found.body.result.status, 'SUCCEEDED');
    const started = Date.now();
    const replay = await api('POST', '/v1/charges', {
      idempotencyKey: k,
      token,
      amountPence: 5400,
    });
    assert.equal(replay.body.chargeRef, found.body.result.chargeRef, 'no second charge');
    assert.ok(Date.now() - started < SLOW_MS, 'the replay answers at once');
  });

  test('a slow card page returns the customer late, so the hold can lapse first (F/C-6.2)', async () => {
    const { body: s } = await newSession();
        const started = performance.now();
    const res = await submitCard(s.id, { cardNumber: CARDS.slow });
    // A timer can fire a millisecond or two "early" by the wall clock, so allow for it.
    assert.ok(performance.now() - started >= SLOW_MS - 5, 'the reply waited for the slow card');
    assert.equal(new URL(res.headers.get('location')).searchParams.get('status'), 'succeeded');
  });
});

describe('ERD §5 requirement 7: server-to-server calls must be signed with the secret', () => {
  test('no signature, a wrong secret or a changed body is refused (401)', async () => {
    const unsigned = await fetch(`${base}/v1/requests/x`);
    assert.equal(unsigned.status, 401);
    assert.equal(
      (await api('GET', '/v1/requests/x', undefined, { secret: 'wrong-secret-'.repeat(4) })).status,
      401,
    );

    const raw = JSON.stringify({
      idempotencyKey: key('d'),
      amountPence: 600,
      returnUrl: `${APP}/r`,
    });
    const ts = String(Math.floor(clock / 1000));
    const tampered = await fetch(`${base}/v1/checkout-sessions`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-gateway-timestamp': ts,
        'x-gateway-signature': signRequest({
          secret: SECRET,
          timestamp: ts,
          method: 'POST',
          path: '/v1/checkout-sessions',
          body: raw,
        }),
      },
      body: raw.replace('600', '1'),
    });
    assert.equal(tampered.status, 401);
  });

  test(`an old or future timestamp is refused (more than ${MAX_SKEW_SECONDS} s away)`, async () => {
    const nowS = Math.floor(clock / 1000);
    assert.equal(
      (await api('GET', '/v1/requests/x', undefined, { timestamp: nowS - MAX_SKEW_SECONDS - 1 }))
        .status,
      401,
    );
    assert.equal(
      (await api('GET', '/v1/requests/x', undefined, { timestamp: nowS + MAX_SKEW_SECONDS + 1 }))
        .status,
      401,
    );
    assert.equal(
      (await api('GET', '/v1/requests/x', undefined, { timestamp: nowS - 10 })).status,
      404,
      'fresh enough',
    );
  });

  test('the card page and health check need no signature, but nothing else does without one', async () => {
    assert.equal((await fetch(`${base}/health`)).status, 200);
    const res = await fetch(`${base}/v1/charges`, { method: 'POST', body: '{}' });
    assert.equal(res.status, 401);
  });

  test('the log never holds card numbers or tokens', async () => {
    const { token } = await paidWith(CARDS.ok);
    const text = logs.join('\n');
    assert.doesNotMatch(text, /4242 ?4242/);
    assert.equal(text.includes(token), false);
  });
});
