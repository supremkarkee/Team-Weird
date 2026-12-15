import assert from 'node:assert/strict';
import { randomBytes, randomUUID } from 'node:crypto';
import { inspect } from 'node:util';
import { test } from 'node:test';
import { createGatewayClient } from '../gateway-client.js';

const config = {
  gatewayUrl: 'http://127.0.0.1:4000',
  gatewaySecret: randomBytes(32).toString('hex'),
};
const input = { bookingId: randomUUID(), token: 'tok_synthetic_test', amountPence: 600 };

test('T-21.1: redirects are not followed and rejected provider bodies are never exposed', async () => {
  let calls = 0;
  let cancelled = false;
  const client = createGatewayClient({
    ...config,
    fetchImpl: async (_url, options) => {
      calls += 1;
      assert.equal(options.redirect, 'manual');
      return {
        status: 302,
        body: {
          cancel: async () => {
            cancelled = true;
          },
        },
        json: async () => {
          throw new Error('Response body must not be read');
        },
      };
    },
  });
  await assert.rejects(client.charge(input), { code: 'GATEWAY_HTTP_ERROR', httpStatus: 302 });
  assert.equal(calls, 1);
  assert.equal(cancelled, true);
});

test('T-21.1: timeout also covers a response body that stalls after headers', async () => {
  let calls = 0;
  const client = createGatewayClient({
    ...config,
    timeoutMs: 20,
    fetchImpl: async (_url, { signal }) => {
      calls += 1;
      return {
        status: 201,
        json: () =>
          new Promise((_resolve, reject) => {
            signal.addEventListener('abort', () => reject(new Error('Synthetic body timeout')), {
              once: true,
            });
          }),
      };
    },
  });
  await assert.rejects(client.charge(input), { code: 'GATEWAY_TIMEOUT' });
  assert.equal(calls, 1);
});

test('T-21.1: malformed JSON and unexpected response shapes never look like success', async () => {
  const responses = [
    {
      status: 201,
      json: async () => {
        throw new Error(config.gatewaySecret);
      },
    },
    { status: 201, json: async () => null },
    { status: 201, json: async () => [] },
    { status: 201, json: async () => ({ status: 'SUCCEEDED' }) },
    {
      status: 201,
      json: async () => ({ status: 'SUCCEEDED', chargeRef: 'ch_synthetic123', amountPence: 1 }),
    },
    { status: 402, json: async () => ({ status: 'SUCCEEDED', amountPence: 600 }) },
  ];
  for (const response of responses) {
    const client = createGatewayClient({ ...config, fetchImpl: async () => response });
    await assert.rejects(client.charge(input), (error) => {
      assert.equal(error.code, 'GATEWAY_PROTOCOL_ERROR');
      assert.equal(inspect(error).includes(config.gatewaySecret), false);
      return true;
    });
  }
});

test('T-21.1: invalid money, references and configuration fail before any request', async () => {
  let calls = 0;
  const client = createGatewayClient({
    ...config,
    fetchImpl: async () => {
      calls += 1;
    },
  });
  for (const amountPence of [0, -1, 1.5, '600', 10_000_001]) {
    await assert.rejects(client.charge({ ...input, amountPence }), TypeError);
  }
  await assert.rejects(client.getCheckoutSession('../different-host'), TypeError);
  await assert.rejects(client.charge({ ...input, reference: 'a'.repeat(101) }), TypeError);
  await assert.rejects(
    client.refund({ ...input, type: 'BALANCE', chargeRef: 'ch_synthetic123' }),
    TypeError,
  );
  assert.equal(calls, 0);
  for (const gatewayUrl of [
    'file:///local',
    'http://user:password@example.invalid',
    'http://example.invalid/base',
    'http://example.invalid/?query=1',
    'not-a-url',
  ]) {
    assert.throws(() => createGatewayClient({ ...config, gatewayUrl }), TypeError);
  }
  assert.throws(() => createGatewayClient({ ...config, gatewaySecret: undefined }), TypeError);
  assert.throws(() => createGatewayClient({ ...config, timeoutMs: 0 }), TypeError);
});
