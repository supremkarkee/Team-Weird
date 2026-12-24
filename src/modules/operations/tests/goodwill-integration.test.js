import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import { randomUUID } from 'node:crypto';
import request from 'supertest';

import {
  agent,
  booking,
  path,
  pool,
  host,
  tech,
  customerHost,
  app,
} from './helpers/admin-bookings.js';

function goodwillUrl(id) {
  return `${path}/${id}/goodwill-refund`;
}

async function openGoodwill(id) {
  const client = await agent();

  return client.get(goodwillUrl(id)).set('Host', host).expect(200);
}

async function readBooking(id) {
  const result = await pool.query('SELECT * FROM booking WHERE id = $1', [id]);

  return result.rows[0];
}

describe('T-67.4 W-31 to W-38 navigation', () => {
  for (const status of ['COMPLETED', 'NO_SHOW', 'UNRESOLVED']) {
    test(`provides working goodwill navigation for ${status}`, async () => {
      const id = await booking({ status });
      const client = await agent();

      const detail = await client.get(`${path}/${id}`).set('Host', host).expect(200);

      const link = detail.text.match(/<a\b[^>]*class="goodwill-booking-link"[^>]*href="([^"]+)"/);

      assert.ok(link);
      assert.equal(link[1], goodwillUrl(id));

      const response = await client.get(link[1]).set('Host', host).expect(200);

      assert.match(response.text, /Goodwill refund/i);
      assert.match(response.text, /Full service/i);
    });
  }

  for (const status of [
    'CONFIRMED',
    'REASSIGNMENT_REQUIRED',
    'CUSTOMER_CANCELLED',
    'CANCELLED_ADMIN',
    'EXPIRED',
  ]) {
    test(`hides goodwill navigation for ${status}`, async () => {
      const id = await booking({ status });
      const client = await agent();

      const response = await client.get(`${path}/${id}`).set('Host', host).expect(200);

      assert.ok(!response.text.includes(goodwillUrl(id)));
      assert.doesNotMatch(response.text, /goodwill-booking-link/);
    });
  }

  test('provides booking-specific return navigation', async () => {
    const id = await booking({ status: 'COMPLETED' });
    const response = await openGoodwill(id);

    assert.ok(response.text.includes(`href="${path}/${id}"`));
  });

  test('returns to the original booking detail successfully', async () => {
    const id = await booking({ status: 'NO_SHOW' });
    const client = await agent();

    const response = await client.get(goodwillUrl(id)).set('Host', host).expect(200);

    const url = `${path}/${id}`;

    assert.ok(response.text.includes(`href="${url}"`));

    const detail = await client.get(url).set('Host', host).expect(200);

    assert.match(detail.text, /Full service/i);
  });
});

describe('T-67.4 W-38 application access controls', () => {
  test('allows an authenticated garage administrator', async () => {
    const id = await booking({ status: 'COMPLETED' });

    await openGoodwill(id);
  });

  test('rejects an authenticated technician', async () => {
    const id = await booking({ status: 'COMPLETED' });
    const client = await agent(tech);

    await client.get(goodwillUrl(id)).set('Host', host).expect(403);
  });

  test('hides goodwill refunds from the customer portal', async () => {
    const id = await booking({ status: 'COMPLETED' });

    await request(app).get(goodwillUrl(id)).set('Host', customerHost).expect(404);
  });

  test('rejects an unknown booking identifier', async () => {
    const client = await agent();

    await client.get(goodwillUrl(randomUUID())).set('Host', host).expect(404);
  });

  test('rejects a malformed booking identifier', async () => {
    const client = await agent();

    await client.get(goodwillUrl('invalid-booking')).set('Host', host).expect(404);
  });

  test('prevents caching of administrator refund information', async () => {
    const id = await booking({ status: 'COMPLETED' });
    const response = await openGoodwill(id);

    assert.match(response.headers['cache-control'], /no-store/);
  });

  test('returns a rendered HTML document', async () => {
    const id = await booking({ status: 'COMPLETED' });
    const response = await openGoodwill(id);

    assert.match(response.headers['content-type'], /text\/html/);
    assert.match(response.text, /Goodwill refund/i);
  });
});

describe('T-67.4 W-38 financial and privacy safeguards', () => {
  test('renders the correct booking service', async () => {
    const id = await booking({
      status: 'COMPLETED',
      service: 'Goodwill integration service',
    });

    const response = await openGoodwill(id);

    assert.match(response.text, /Goodwill integration service/);
  });

  test('excludes administrator notes from the refund page', async () => {
    const id = await booking({ status: 'COMPLETED' });

    await pool.query(
      'UPDATE booking SET customer_id = NULL, vehicle_id = NULL, registration_snapshot = NULL, admin_note = $1 WHERE id = $2',
      ['PRIVATE_GOODWILL_ADMIN_NOTE', id],
    );

    const response = await openGoodwill(id);

    assert.ok(!response.text.includes('PRIVATE_GOODWILL_ADMIN_NOTE'));
  });

  test('excludes vehicle registration and VIN information', async () => {
    const id = await booking({ status: 'COMPLETED' });
    const response = await openGoodwill(id);

    assert.ok(!response.text.includes('AB12CDE'));
    assert.ok(!response.text.includes('TEST1234567890123'));
  });

  test('escapes database service names during rendering', async () => {
    const id = await booking({
      status: 'COMPLETED',
      service: '<strong>Example service</strong>',
    });

    const response = await openGoodwill(id);

    assert.ok(!response.text.includes('<strong>Example service</strong>'));
    assert.ok(response.text.includes('&lt;strong&gt;'));
  });

  test('renders a booking-specific POST form', async () => {
    const id = await booking({ status: 'COMPLETED' });
    const response = await openGoodwill(id);

    const form = response.text.match(/<form\b[^>]*class="goodwill-form"[^>]*>[\s\S]*?<\/form>/);

    assert.ok(form);
    assert.match(form[0], /method="post"/i);
    assert.ok(form[0].includes(`action="${goodwillUrl(id)}"`));
  });

  test('includes a non-empty CSRF token in the goodwill form', async () => {
    const id = await booking({ status: 'COMPLETED' });
    const response = await openGoodwill(id);

    const form = response.text.match(/<form\b[^>]*class="goodwill-form"[^>]*>[\s\S]*?<\/form>/);

    assert.ok(form);
    assert.match(form[0], /name="_csrf"\s+value="[^"]+"/);
  });

  test('disables submission without authoritative payment information', async () => {
    const id = await booking({ status: 'COMPLETED' });
    const response = await openGoodwill(id);

    const form = response.text.match(/<form\b[^>]*class="goodwill-form"[^>]*>[\s\S]*?<\/form>/);

    assert.ok(form);
    assert.match(form[0], /<button\b[^>]*\bdisabled\b[^>]*>/);
  });

  test('opening the refund page preserves the booking record', async () => {
    const id = await booking({ status: 'COMPLETED' });

    const before = await readBooking(id);

    await openGoodwill(id);

    assert.deepEqual(await readBooking(id), before);
  });

  test('repeated page access creates no payment transactions', async () => {
    const id = await booking({ status: 'NO_SHOW' });

    const payments = async () =>
      (
        await pool.query('SELECT * FROM payment_transaction WHERE booking_id = $1 ORDER BY id', [
          id,
        ])
      ).rows;

    const before = await payments();

    await openGoodwill(id);
    await openGoodwill(id);

    assert.deepEqual(await payments(), before);
  });

  test('opening the refund page creates no invoice or credit note', async () => {
    const id = await booking({ status: 'UNRESOLVED' });

    const documents = async () =>
      (
        await pool.query(
          'SELECT invoice_number, document_type FROM invoice WHERE booking_id = $1 ORDER BY invoice_number',
          [id],
        )
      ).rows;

    const before = await documents();

    await openGoodwill(id);

    assert.deepEqual(await documents(), before);
  });
});
