// Real HTTP requests to the T-20 mock; cards are submitted only by the simulated
// browser below. The app client accepts provider tokens, never card details.
import assert from 'node:assert/strict';
import { randomBytes, randomUUID } from 'node:crypto';
import { inspect } from 'node:util';
import { before, after, test } from 'node:test';
import { createGateway } from '../../../../gateway/src/gateway.js';
import { TEST_CARDS } from '../../../../gateway/src/cards.js';
import { createGatewayClient, createIdempotencyKey } from '../gateway-client.js';
import { runInTransaction } from '../../../shared/transaction-context.js';

const secret = randomBytes(32).toString('hex');
const clock = Date.parse('2030-01-02T12:00:00Z');
const app = 'http://app.localhost:3000';
const logs = [];
let server;
let base;
let client;

before(async () => {
  server = createGateway({
    secret,
    publicUrl: 'http://pay.localhost:4000',
    allowedReturnOrigins: [app],
    now: () => clock,
    slowMs: 500,
    log: (line) => logs.push(line),
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  base = `http://127.0.0.1:${server.address().port}`;
  client = makeClient();
});

after(() => new Promise((resolve) => server.close(resolve)));

function makeClient(overrides = {}) {
  return createGatewayClient({
    gatewayUrl: base,
    gatewaySecret: secret,
    now: () => clock,
    ...overrides,
  });
}

async function paidWith(behaviour = 'SUCCEEDS') {
  const bookingId = randomUUID();
  const session = await client.createCheckoutSession({
    bookingId,
    amountPence: 600,
    returnUrl: `${app}/checkout/return`,
  });
  const cardNumber = Object.entries(TEST_CARDS).find(([, value]) => value === behaviour)[0];
  const browser = await fetch(`${base}/pay/${session.id}`, {
    method: 'POST',
    redirect: 'manual',
    headers: { 'content-type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ action: 'pay', cardNumber, expiry: '12/39', cvc: '123' }),
  });
  await browser.arrayBuffer();
  return {
    bookingId,
    returned: new URL(browser.headers.get('location')),
    session: await client.getCheckoutSession(session.id),
  };
}

test('T-21.1 / BR-17: keys are stable and refunds support persisted part sequences', () => {
  const id = randomUUID();
  assert.equal(createIdempotencyKey(id, 'BALANCE'), `${id}:BALANCE`);
  assert.equal(createIdempotencyKey(id.toUpperCase(), 'BALANCE'), `${id}:BALANCE`);
  assert.equal(createIdempotencyKey(id, 'DEPOSIT_REFUND', 2), `${id}:DEPOSIT_REFUND:2`);
  assert.throws(() => createIdempotencyKey(id, 'MANUAL_SETTLEMENT'), TypeError);
  assert.throws(() => createIdempotencyKey(id, 'BALANCE', 1), TypeError);
  assert.throws(() => createIdempotencyKey('not-a-booking', 'DEPOSIT'), TypeError);
  for (const sequence of [0, -1, 1.5, '1', Number.MAX_SAFE_INTEGER + 1]) {
    assert.throws(() => createIdempotencyKey(id, 'SERVICE_REFUND', sequence), TypeError);
  }
});

test('T-21.1: signed checkout and session lookup succeed against the mock', async () => {
  const { session } = await paidWith();
  assert.equal(session.status, 'SUCCEEDED');
  assert.equal(session.amountPence, 600);
  assert.match(session.token, /^tok_/);
  assert.equal((await client.health()).status, 'ok');
});

test('T-21.1 / BR-17: checkout replay preserves the session and signs exact UTF-8 bytes', async () => {
  const input = {
    bookingId: randomUUID(),
    amountPence: 600,
    returnUrl: `${app}/checkout/return`,
    reference: 'Service café – synthetic test',
  };
  const first = await client.createCheckoutSession(input);
  const second = await client.createCheckoutSession(input);
  assert.equal(second.id, first.id);
  const found = await client.lookupRequest({ bookingId: input.bookingId, type: 'DEPOSIT' });
  assert.equal(found.result.id, first.id);
});

test('T-21.1: a declined deposit is read from the signed session lookup', async () => {
  const { session } = await paidWith('DECLINED');
  assert.equal(session.status, 'FAILED');
  assert.equal(session.failureCode, 'card_declined');
  assert.equal(session.token, null);
});

test('T-21.1 / BR-17: repeated delivery of a balance charge cannot charge twice', async () => {
  const { bookingId, session } = await paidWith();
  const input = { bookingId, token: session.token, amountPence: 5400 };
  const first = await client.charge(input);
  const replay = await client.charge(input);
  assert.equal(first.status, 'SUCCEEDED');
  assert.deepEqual(replay, first);
  const lookup = await client.lookupRequest({ bookingId, type: 'BALANCE' });
  assert.deepEqual(lookup.result, first);
  assert.equal(lookup.operation, 'charge');
  await assert.rejects(client.charge({ ...input, amountPence: 1 }), {
    code: 'GATEWAY_HTTP_ERROR',
    httpStatus: 409,
  });
});

test('T-21.1: a declined later charge is a FAILED result, not a transport error', async () => {
  const { bookingId, session } = await paidWith('LATER_CHARGES_FAIL');
  const result = await client.charge({ bookingId, token: session.token, amountPence: 5400 });
  assert.equal(result.status, 'FAILED');
  assert.equal(result.failureCode, 'card_declined');
});

test('T-21.1: refund success and split-refund keys use the original charge reference', async () => {
  const { bookingId, session } = await paidWith();
  const input = {
    bookingId,
    type: 'DEPOSIT_REFUND',
    sequence: 1,
    chargeRef: session.chargeRef,
    amountPence: 200,
  };
  const first = await client.refund(input);
  assert.equal(first.status, 'SUCCEEDED');
  assert.equal(first.chargeRef, session.chargeRef);
  assert.deepEqual(await client.refund(input), first);
  const second = await client.refund({ ...input, sequence: 2 });
  assert.notEqual(second.refundRef, first.refundRef);
  await assert.rejects(client.refund({ ...input, sequence: 3, amountPence: 300 }), {
    code: 'GATEWAY_HTTP_ERROR',
    httpStatus: 422,
  });
});

test('T-21.1: a failed refund is returned for the payment service to record', async () => {
  const { bookingId, session } = await paidWith('REFUNDS_FAIL');
  const result = await client.refund({
    bookingId,
    type: 'DEPOSIT_REFUND',
    chargeRef: session.chargeRef,
    amountPence: 600,
  });
  assert.equal(result.status, 'FAILED');
  assert.equal(result.failureCode, 'refund_failed');
});

test('T-21.1 / BR-17: timeout is unknown, is never retried, and can be reconciled by key', async () => {
  const { bookingId, session } = await paidWith('SLOW');
  let attempts = 0;
  const slowClient = makeClient({
    timeoutMs: 100,
    fetchImpl: (...args) => {
      attempts += 1;
      return fetch(...args);
    },
  });
  await assert.rejects(slowClient.charge({ bookingId, token: session.token, amountPence: 5400 }), {
    code: 'GATEWAY_TIMEOUT',
  });
  assert.equal(attempts, 1);
  const outcome = await client.lookupRequest({ bookingId, type: 'BALANCE' });
  assert.equal(outcome.result.status, 'SUCCEEDED');
  assert.equal(outcome.httpStatus, 201);
});

test('T-21.1 / BR-17: lookup of a never-sent key returns null without a write', async () => {
  assert.equal(await client.lookupRequest({ bookingId: randomUUID(), type: 'BALANCE' }), null);
});

test('T-21.1: wrong or stale signatures are refused by the real mock', async () => {
  for (const bad of [
    makeClient({ gatewaySecret: randomBytes(32).toString('hex') }),
    makeClient({ now: () => clock + 301_000 }),
  ]) {
    await assert.rejects(
      bad.createCheckoutSession({
        bookingId: randomUUID(),
        amountPence: 600,
        returnUrl: `${app}/return`,
      }),
      {
        code: 'GATEWAY_HTTP_ERROR',
        httpStatus: 401,
      },
    );
  }
});

test('T-21.1: browser returns are verified but require a subsequent session lookup', async () => {
  const { returned, session } = await paidWith();
  const input = {
    sessionId: returned.searchParams.get('session'),
    status: returned.searchParams.get('status'),
    timestamp: returned.searchParams.get('ts'),
    signature: returned.searchParams.get('sig'),
  };
  assert.equal(client.verifyReturn(input), true);
  assert.equal(client.verifyReturn({ ...input, status: 'failed' }), false);
  assert.equal(client.verifyReturn({ ...input, signature: 'bad' }), false);
  assert.equal(makeClient({ now: () => clock + 301_000 }).verifyReturn(input), false);
  assert.equal(makeClient({ now: () => clock - 301_000 }).verifyReturn(input), false);
  assert.equal(session.status, 'SUCCEEDED');
});

test('T-21.1 / BR-18: no gateway operation reaches fetch inside a transaction', async () => {
  let calls = 0;
  const guarded = makeClient({
    fetchImpl: async () => {
      calls += 1;
      throw new Error('unexpected');
    },
  });
  const id = randomUUID();
  const operations = [
    () => guarded.createCheckoutSession({ bookingId: id, amountPence: 600, returnUrl: `${app}/r` }),
    () => guarded.getCheckoutSession('cs_synthetic123'),
    () => guarded.charge({ bookingId: id, token: 'tok_xxxxxxxx', amountPence: 600 }),
    () =>
      guarded.refund({
        bookingId: id,
        type: 'DEPOSIT_REFUND',
        chargeRef: 'ch_synthetic123',
        amountPence: 600,
      }),
    () => guarded.lookupRequest({ bookingId: id, type: 'BALANCE' }),
    () => guarded.health(),
  ];
  await runInTransaction(async () => {
    await Promise.resolve();
    for (const operation of operations) {
      await assert.rejects(operation(), { code: 'GATEWAY_IN_TRANSACTION' });
    }
  });
  assert.equal(calls, 0);
});

test('T-21.1 / NFR-SEC-11: errors omit tokens, signatures, provider bodies and credentials', async () => {
  const { bookingId, session } = await paidWith();
  const broken = makeClient({
    fetchImpl: async () => {
      throw new Error(`${session.token} ${secret} raw-provider-data`);
    },
  });
  await assert.rejects(
    broken.charge({ bookingId, token: session.token, amountPence: 600 }),
    (error) => {
      const visible = inspect(error, { depth: 5 });
      for (const value of [secret, session.token, 'raw-provider-data']) {
        assert.equal(visible.includes(value), false);
      }
      assert.equal(error.code, 'GATEWAY_NETWORK_ERROR');
      return true;
    },
  );
  assert.equal(logs.join('\n').includes(secret), false);
  assert.equal(logs.join('\n').includes(session.token), false);
});
