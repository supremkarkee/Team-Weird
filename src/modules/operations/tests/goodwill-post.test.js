import assert from 'node:assert/strict';
import { describe, test } from 'node:test';

import { agent, booking, path, pool, host } from './helpers/admin-bookings.js';

/**
 * T-67.4 / US-BK-14 / W-38
 * Obtain a genuine authenticated session and CSRF token.
 */
async function prepareGoodwill(status = 'COMPLETED') {
  const id = await booking({ status });
  const client = await agent();
  const url = `${path}/${id}/goodwill-refund`;

  const page = await client.get(url).set('Host', host).expect(200);

  const form = page.text.match(/<form\b[^>]*class="goodwill-form"[^>]*>[\s\S]*?<\/form>/);

  assert.ok(form);

  const token = form[0].match(/name="_csrf"\s+value="([^"]+)"/);

  assert.ok(token);
  assert.ok(token[1]);

  function submit(values = {}) {
    return client
      .post(url)
      .set('Host', host)
      .type('form')
      .send({
        _csrf: token[1],
        ...values,
      });
  }

  return { id, client, url, submit };
}

const validReason = 'Customer service goodwill adjustment';

describe('T-67.4 W-38 refund percentage POST validation', () => {
  for (const [description, value] of [
    ['empty percentage', ''],
    ['whitespace percentage', '   '],
    ['zero percentage', '0'],
    ['negative percentage', '-1'],
    ['percentage above maximum', '101'],
    ['excessive percentage', '999999'],
    ['fractional percentage', '12.5'],
    ['scientific notation', '1e2'],
    ['percentage symbol', '50%'],
    ['alphabetic input', 'abc'],
    ['non-finite input', 'Infinity'],
    ['signed positive percentage', '+50'],
  ]) {
    test(`rejects ${description}`, async () => {
      const { submit } = await prepareGoodwill();

      const response = await submit({
        refundPercent: value,
        reason: validReason,
      }).expect(400);

      assert.match(response.text, /id="goodwill-percentage-error"/);

      assert.match(response.text, /aria-invalid="true"/);
    });
  }

  test('rejects an omitted percentage', async () => {
    const { submit } = await prepareGoodwill();

    const response = await submit({
      reason: validReason,
    }).expect(400);

    assert.match(response.text, /id="goodwill-percentage-error"/);
  });

  test('rejects repeated percentage fields', async () => {
    const { submit } = await prepareGoodwill();

    const response = await submit({
      refundPercent: ['25', '100'],
      reason: validReason,
    }).expect(400);

    assert.match(response.text, /id="goodwill-percentage-error"/);
  });
});

describe('T-67.4 W-38 administrator reason POST validation', () => {
  for (const [description, value] of [
    ['empty reason', ''],
    ['whitespace-only reason', '     '],
    ['tab-only reason', '\t\t'],
    ['newline-only reason', '\n\n'],
    ['501-character reason', 'A'.repeat(501)],
    ['excessively long reason', 'B'.repeat(2000)],
  ]) {
    test(`rejects ${description}`, async () => {
      const { submit } = await prepareGoodwill();

      const response = await submit({
        refundPercent: '50',
        reason: value,
      }).expect(400);

      assert.match(response.text, /id="goodwill-reason-error"/);

      assert.match(response.text, /aria-invalid="true"/);
    });
  }

  test('rejects an omitted reason', async () => {
    const { submit } = await prepareGoodwill();

    const response = await submit({
      refundPercent: '50',
    }).expect(400);

    assert.match(response.text, /id="goodwill-reason-error"/);
  });

  test('rejects repeated reason fields', async () => {
    const { submit } = await prepareGoodwill();

    const response = await submit({
      refundPercent: '50',
      reason: ['First reason', 'Second reason'],
    }).expect(400);

    assert.match(response.text, /id="goodwill-reason-error"/);
  });
});

describe('T-67.4 W-38 retained values and accessible errors', () => {
  test('displays both errors for an empty submission', async () => {
    const { submit } = await prepareGoodwill();

    const response = await submit().expect(400);

    assert.match(response.text, /id="goodwill-reason-error"/);
    assert.match(response.text, /id="goodwill-percentage-error"/);
  });

  test('retains the reason after a percentage error', async () => {
    const { submit } = await prepareGoodwill();

    const response = await submit({
      refundPercent: '101',
      reason: validReason,
    }).expect(400);

    assert.ok(response.text.includes(validReason));
  });

  test('retains the percentage after a reason error', async () => {
    const { submit } = await prepareGoodwill();

    const response = await submit({
      refundPercent: '45',
      reason: '',
    }).expect(400);

    assert.match(response.text, /value="45"/);
  });

  test('retains the submitted invalid percentage for correction', async () => {
    const { submit } = await prepareGoodwill();

    const response = await submit({
      refundPercent: '101',
      reason: validReason,
    }).expect(400);

    assert.match(response.text, /value="101"/);
  });

  test('escapes retained administrator-provided markup', async () => {
    const { submit } = await prepareGoodwill();

    const response = await submit({
      refundPercent: '101',
      reason: '<strong>Goodwill adjustment</strong>',
    }).expect(400);

    assert.ok(!response.text.includes('<strong>Goodwill adjustment</strong>'));

    assert.ok(response.text.includes('&lt;strong&gt;'));
  });

  test('preserves private cache controls after validation errors', async () => {
    const { submit } = await prepareGoodwill();

    const response = await submit().expect(400);

    assert.match(response.headers['cache-control'], /no-store/);
  });

  test('retains the booking-specific form action after validation errors', async () => {
    const { submit, url } = await prepareGoodwill();

    const response = await submit().expect(400);

    assert.ok(response.text.includes(`action="${url}"`));
  });

  test('retains CSRF protection after validation errors', async () => {
    const { submit } = await prepareGoodwill();

    const response = await submit().expect(400);

    const form = response.text.match(/<form\b[^>]*class="goodwill-form"[^>]*>[\s\S]*?<\/form>/);

    assert.ok(form);
    assert.match(form[0], /name="_csrf"\s+value="[^"]+"/);
  });

  test('does not reflect unexpected financial fields', async () => {
    const { submit } = await prepareGoodwill();

    const response = await submit({
      reason: '',
      refundPercent: '101',
      paymentToken: 'PRIVATE_PAYMENT_TOKEN_106',
      gatewayReference: 'PRIVATE_GATEWAY_REFERENCE_106',
      refundDestination: 'PRIVATE_DESTINATION_106',
    }).expect(400);

    assert.ok(!response.text.includes('PRIVATE_PAYMENT_TOKEN_106'));
    assert.ok(!response.text.includes('PRIVATE_GATEWAY_REFERENCE_106'));
    assert.ok(!response.text.includes('PRIVATE_DESTINATION_106'));
  });

  test('preserves the original booking after invalid submission', async () => {
    const { submit, id } = await prepareGoodwill();

    const read = async () =>
      (await pool.query('SELECT * FROM booking WHERE id = $1', [id])).rows[0];

    const before = await read();

    await submit({
      refundPercent: '101',
      reason: validReason,
    }).expect(400);

    assert.deepEqual(await read(), before);
  });
});

describe('T-67.4 valid input with unavailable payment processing', () => {
  for (const percentage of ['1', '50', '100']) {
    test(`accepts ${percentage} percent validation and refuses unavailable processing`, async () => {
      const { submit } = await prepareGoodwill();

      const response = await submit({
        refundPercent: percentage,
        reason: validReason,
      }).expect(503);

      assert.doesNotMatch(response.text, /id="goodwill-percentage-error"/);

      assert.doesNotMatch(response.text, /id="goodwill-reason-error"/);

      assert.ok(response.text.includes(validReason));
      assert.match(response.headers['cache-control'], /no-store/);
    });
  }

  test('accepts a 500-character reason without processing a refund', async () => {
    const { submit } = await prepareGoodwill();

    const reason = 'A'.repeat(500);

    const response = await submit({
      refundPercent: '50',
      reason,
    }).expect(503);

    assert.ok(response.text.includes(reason));
    assert.doesNotMatch(response.text, /id="goodwill-reason-error"/);
  });

  test('keeps submission disabled when payment processing is unavailable', async () => {
    const { submit } = await prepareGoodwill();

    const response = await submit({
      refundPercent: '50',
      reason: validReason,
    }).expect(503);

    const form = response.text.match(/<form\b[^>]*class="goodwill-form"[^>]*>[\s\S]*?<\/form>/);

    assert.ok(form);
    assert.match(form[0], /<button\b[^>]*\bdisabled\b[^>]*>/);
  });
});
