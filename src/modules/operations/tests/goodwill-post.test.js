import { addHistory } from './helpers/booking-history.js';
import assert from 'node:assert/strict';
import { describe, test } from 'node:test';

import {
  agent,
  booking,
  path,
  pool,
  host,
  tech,
  admin,
  customerHost,
} from './helpers/admin-bookings.js';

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

/**
 * T-67.4 POST security enforcement.
 * Verify CSRF, role restrictions and booking-state rechecks
 * through the complete application middleware pipeline.
 */
describe('T-67.4 POST security enforcement', () => {
  async function bookingRecord(id) {
    const result = await pool.query('SELECT * FROM booking WHERE id = $1', [id]);

    return result.rows[0];
  }

  async function sessionToken(client) {
    const page = await client.get('/').set('Host', host).expect(200);

    const match = page.text.match(/name="_csrf"\s+value="([^"]+)"/);

    assert.ok(match);
    assert.ok(match[1]);

    return match[1];
  }

  function postRefund(client, url, values = {}) {
    return client
      .post(url)
      .set('Host', host)
      .type('form')
      .send({
        refundPercent: '50',
        reason: validReason,
        ...values,
      });
  }

  test('NFR-SEC-08: rejects a missing CSRF token', async () => {
    const { client, url } = await prepareGoodwill();

    await postRefund(client, url).expect(403);
  });

  test('NFR-SEC-08: rejects an empty CSRF token', async () => {
    const { client, url } = await prepareGoodwill();

    await postRefund(client, url, {
      _csrf: '',
    }).expect(403);
  });

  test('NFR-SEC-08: rejects an invalid CSRF token', async () => {
    const { client, url } = await prepareGoodwill();

    await postRefund(client, url, {
      _csrf: 'invalid-test-token',
    }).expect(403);
  });

  test('NFR-SEC-08: rejects a CSRF token from another session', async () => {
    const { client, url } = await prepareGoodwill();

    const otherSession = await agent();
    const otherToken = await sessionToken(otherSession);

    await postRefund(client, url, {
      _csrf: otherToken,
    }).expect(403);
  });

  test('CSRF rejection preserves the complete booking record', async () => {
    const { id, client, url } = await prepareGoodwill();

    const before = await bookingRecord(id);

    await postRefund(client, url, {
      _csrf: 'invalid-test-token',
    }).expect(403);

    assert.deepEqual(await bookingRecord(id), before);
  });

  test('MS-BK-09: rejects a technician with a valid session token', async () => {
    const { url } = await prepareGoodwill();

    const technician = await agent(tech);
    const token = await sessionToken(technician);

    await postRefund(technician, url, {
      _csrf: token,
    }).expect(403);
  });

  test('rejects administrator identity supplied by a technician', async () => {
    const { url } = await prepareGoodwill();

    const technician = await agent(tech);
    const token = await sessionToken(technician);

    await postRefund(technician, url, {
      _csrf: token,
      role: 'GARAGE_ADMIN',
      actorId: admin.id,
      administratorId: admin.id,
    }).expect(403);
  });

  test('technician rejection preserves the original booking', async () => {
    const { id, url } = await prepareGoodwill();

    const before = await bookingRecord(id);

    const technician = await agent(tech);
    const token = await sessionToken(technician);

    await postRefund(technician, url, {
      _csrf: token,
    }).expect(403);

    assert.deepEqual(await bookingRecord(id), before);
  });

  test('rejects submission to the customer portal without a valid customer portal token', async () => {
    const { client, url } = await prepareGoodwill();

    await client
      .post(url)
      .set('Host', customerHost)
      .type('form')
      .send({
        refundPercent: '50',
        reason: validReason,
      })
      .expect(403);
  });

  test('authorisation occurs before refund field validation', async () => {
    const { url } = await prepareGoodwill();

    const technician = await agent(tech);
    const token = await sessionToken(technician);

    await postRefund(technician, url, {
      _csrf: token,
      refundPercent: '101',
      reason: '',
    }).expect(403);
  });

  test('rejects a malformed booking identifier with valid CSRF', async () => {
    const { client } = await prepareGoodwill();

    const token = await sessionToken(client);

    await postRefund(client, `${path}/invalid-booking/goodwill-refund`, { _csrf: token }).expect(
      404,
    );
  });

  test('rejects an unknown booking identifier with valid CSRF', async () => {
    const { client } = await prepareGoodwill();

    const token = await sessionToken(client);

    await postRefund(client, `${path}/11111111-1111-4111-8111-111111111111/goodwill-refund`, {
      _csrf: token,
    }).expect(404);
  });

  for (const status of [
    'CONFIRMED',
    'REASSIGNMENT_REQUIRED',
    'CANCELLED_ADMIN',
    'CUSTOMER_CANCELLED',
    'EXPIRED',
  ]) {
    test(`BR-27: rechecks ${status} after the refund page was opened`, async () => {
      const { id, submit } = await prepareGoodwill();

      await pool.query('UPDATE booking SET status = $1 WHERE id = $2', [status, id]);

      const before = await bookingRecord(id);

      await submit({
        refundPercent: '50',
        reason: validReason,
      }).expect(409);

      assert.deepEqual(await bookingRecord(id), before);
    });
  }

  test('ignores a submitted eligible state when the database state has changed', async () => {
    const { id, submit } = await prepareGoodwill();

    await pool.query("UPDATE booking SET status = 'CONFIRMED' WHERE id = $1", [id]);

    await submit({
      refundPercent: '50',
      reason: validReason,
      status: 'COMPLETED',
      bookingStatus: 'COMPLETED',
      eligible: 'true',
    }).expect(409);

    assert.equal((await bookingRecord(id)).status, 'CONFIRMED');
  });

  test('rejects an ineligible booking before processing invalid form fields', async () => {
    const { id, submit } = await prepareGoodwill();

    await pool.query("UPDATE booking SET status = 'CONFIRMED' WHERE id = $1", [id]);

    await submit({
      refundPercent: '101',
      reason: '',
    }).expect(409);
  });
});

/**
 * T-67.4 financial record preservation.
 *
 * Existing deposit history must remain unchanged when goodwill
 * processing is unavailable or a submission is rejected.
 */
describe('T-67.4 financial record preservation', () => {
  async function preparePaidBooking(status = 'COMPLETED') {
    const context = await prepareGoodwill(status);

    await addHistory(context.id);

    return context;
  }

  async function readPayments(id) {
    const result = await pool.query(
      `SELECT *
       FROM payment_transaction
       WHERE booking_id = $1
       ORDER BY id`,
      [id],
    );

    return result.rows;
  }

  async function readFinancialBooking(id) {
    const result = await pool.query(
      `SELECT
         status,
         balance_status,
         deposit_pence,
         balance_pence,
         price_pence_snapshot
       FROM booking
       WHERE id = $1`,
      [id],
    );

    assert.equal(result.rowCount, 1);

    return result.rows[0];
  }

  async function submitUnavailable(context, extra = {}) {
    return context
      .submit({
        refundPercent: '50',
        reason: validReason,
        ...extra,
      })
      .expect(503);
  }

  for (const status of ['COMPLETED', 'NO_SHOW', 'UNRESOLVED']) {
    test(`preserves existing payments for ${status}`, async () => {
      const context = await preparePaidBooking(status);

      const before = await readPayments(context.id);

      assert.equal(before.length, 1);
      assert.equal(before[0].type, 'DEPOSIT');
      assert.equal(before[0].status, 'SUCCEEDED');
      assert.equal(before[0].amount_pence, 600);

      await submitUnavailable(context);

      assert.deepEqual(await readPayments(context.id), before);
    });

    test(`preserves booking financial state for ${status}`, async () => {
      const context = await preparePaidBooking(status);

      const before = await readFinancialBooking(context.id);

      assert.equal(before.status, status);
      assert.equal(before.deposit_pence, 600);
      assert.equal(before.balance_pence, 5400);
      assert.equal(before.price_pence_snapshot, 6000);

      await submitUnavailable(context);

      assert.deepEqual(await readFinancialBooking(context.id), before);
    });
  }

  test('invalid percentage creates no payment transaction', async () => {
    const context = await preparePaidBooking();

    const before = await readPayments(context.id);

    await context
      .submit({
        refundPercent: '101',
        reason: validReason,
      })
      .expect(400);

    assert.deepEqual(await readPayments(context.id), before);
  });

  test('missing administrator reason preserves payment history', async () => {
    const context = await preparePaidBooking();

    const before = await readPayments(context.id);

    await context
      .submit({
        refundPercent: '50',
        reason: '',
      })
      .expect(400);

    assert.deepEqual(await readPayments(context.id), before);
  });

  test('CSRF rejection preserves successful deposit history', async () => {
    const context = await preparePaidBooking();

    const before = await readPayments(context.id);

    await context
      .submit({
        _csrf: 'invalid-test-token',
        refundPercent: '50',
        reason: validReason,
      })
      .expect(403);

    assert.deepEqual(await readPayments(context.id), before);
  });

  test('repeated unavailable submissions create no duplicate transactions', async () => {
    const context = await preparePaidBooking();

    const before = await readPayments(context.id);

    await submitUnavailable(context);
    await submitUnavailable(context);
    await submitUnavailable(context);

    const after = await readPayments(context.id);

    assert.equal(after.length, 1);
    assert.deepEqual(after, before);
  });

  test('submitted financial overrides leave stored amounts unchanged', async () => {
    const context = await preparePaidBooking();

    const bookingBefore = await readFinancialBooking(context.id);
    const paymentsBefore = await readPayments(context.id);

    await submitUnavailable(context, {
      refundAmountPence: '999999',
      refundablePence: '999999',
      collectedPence: '999999',
      depositPence: '999999',
      balancePence: '0',
      refundedPence: '0',
    });

    assert.deepEqual(await readFinancialBooking(context.id), bookingBefore);

    assert.deepEqual(await readPayments(context.id), paymentsBefore);
  });

  test('submitted gateway references cannot alter original payment records', async () => {
    const context = await preparePaidBooking();

    const before = await readPayments(context.id);

    assert.equal(before[0].gateway_tx_ref, 'private-gateway');

    await submitUnavailable(context, {
      gatewayReference: 'replacement-test-reference',
      paymentToken: 'replacement-test-token',
      refundDestination: 'replacement-test-destination',
      idempotencyKey: 'replacement-test-key',
    });

    const after = await readPayments(context.id);

    assert.deepEqual(after, before);
  });

  test('unavailable response excludes stored gateway information', async () => {
    const context = await preparePaidBooking();

    const response = await submitUnavailable(context);

    assert.ok(!response.text.includes('private-gateway'));
    assert.ok(!response.text.includes('private-token'));

    const payments = await readPayments(context.id);

    assert.ok(!response.text.includes(payments[0].idempotency_key));
  });

  test('unavailable full refund leaves the original deposit intact', async () => {
    const context = await preparePaidBooking();

    const before = await readPayments(context.id);

    await submitUnavailable(context, {
      refundPercent: '100',
    });

    const after = await readPayments(context.id);

    assert.deepEqual(after, before);
    assert.equal(after[0].amount_pence, 600);
    assert.equal(after[0].status, 'SUCCEEDED');
  });

  test('refund attempt does not modify an unrelated booking', async () => {
    const context = await preparePaidBooking();

    const otherId = await booking({
      status: 'COMPLETED',
      bay: 2,
      hour: 11,
      service: 'Unrelated appointment',
    });

    const before = await readFinancialBooking(otherId);

    await submitUnavailable(context, {
      bookingId: otherId,
    });

    assert.deepEqual(await readFinancialBooking(otherId), before);

    assert.equal((await readPayments(otherId)).length, 0);
  });
});
