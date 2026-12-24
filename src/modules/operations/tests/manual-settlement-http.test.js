/**
 * T-68.4 authenticated manual settlement HTTP integration.
 *
 * US-BK-15, BR-39, MS-BK-09, NFR-SEC-08, F/C-4.1, W-37.
 *
 * Uses the existing isolated administrator booking test schema.
 */

import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { before, describe, test } from 'node:test';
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

import { addHistory } from './helpers/booking-history.js';

/**
 * Invoice generation requires independent sequences.
 * Confirm the test schema before creating them.
 */
before(async () => {
  const result = await pool.query(
    'SELECT current_schema() AS schema_name, current_database() AS database_name',
  );

  assert.equal(result.rows[0].database_name, 'garage_test');

  assert.match(result.rows[0].schema_name, /^admin_bookings_\d+$/);

  await pool.query('CREATE SEQUENCE IF NOT EXISTS invoice_number_seq');

  await pool.query('CREATE SEQUENCE IF NOT EXISTS credit_note_number_seq');
});

function settlementUrl(id) {
  return `${path}/${id}/manual-settlement`;
}

async function outstandingBooking() {
  const id = await booking({
    status: 'COMPLETED',
  });

  await pool.query(
    `UPDATE booking
     SET balance_status = 'OUTSTANDING'
     WHERE id = $1`,
    [id],
  );

  await addHistory(id);

  return id;
}

async function readBooking(id) {
  const result = await pool.query('SELECT * FROM booking WHERE id = $1', [id]);

  return result.rows[0];
}

async function readSettlements(id) {
  const result = await pool.query(
    `SELECT *
     FROM payment_transaction
     WHERE booking_id = $1
       AND type = 'MANUAL_SETTLEMENT'
     ORDER BY id`,
    [id],
  );

  return result.rows;
}

async function readInvoices(id) {
  const result = await pool.query(
    `SELECT *
     FROM invoice
     WHERE booking_id = $1
     ORDER BY invoice_number`,
    [id],
  );

  return result.rows;
}

async function readSettlementAudit(id) {
  const result = await pool.query(
    `SELECT *
     FROM audit_event
     WHERE entity_type = 'BOOKING'
       AND entity_id = $1
       AND action = 'MANUAL_SETTLEMENT_RECORDED'`,
    [id],
  );

  return result.rows;
}

function extractSettlementForm(html) {
  const match = html.match(/<form\b[^>]*class="manual-settlement-form"[^>]*>[\s\S]*?<\/form>/);

  assert.ok(match, 'Settlement form missing');

  return match[0];
}

function extractToken(html) {
  const match = html.match(/name="_csrf"\s+value="([^"]+)"/);

  assert.ok(match, 'CSRF token missing');

  return match[1];
}

async function prepareSettlement() {
  const id = await outstandingBooking();
  const client = await agent();
  const url = settlementUrl(id);

  const page = await client.get(url).set('Host', host).expect(200);

  const form = extractSettlementForm(page.text);
  const token = extractToken(form);

  function submit(values = {}) {
    return client
      .post(url)
      .set('Host', host)
      .type('form')
      .send({
        _csrf: token,
        ...values,
      });
  }

  return {
    id,
    client,
    url,
    page,
    form,
    token,
    submit,
  };
}

describe('T-68.4 authenticated settlement page', () => {
  test('allows an authenticated garage administrator', async () => {
    const { page } = await prepareSettlement();

    assert.match(page.text, /<h1>Record manual settlement<\/h1>/);
  });

  test('returns an HTML settlement document', async () => {
    const { page } = await prepareSettlement();

    assert.match(page.headers['content-type'], /text\/html/);
  });

  test('displays the authoritative outstanding amount', async () => {
    const { page } = await prepareSettlement();

    assert.ok(page.text.includes('\u00a354.00'));
    assert.match(page.text, /Outstanding balance/);
  });

  test('displays the correct booking information', async () => {
    const { page } = await prepareSettlement();

    assert.match(page.text, /Full service/);
    assert.match(page.text, /Bay 1/);
    assert.match(page.text, /London time/);
  });

  test('includes the dedicated settlement stylesheet', async () => {
    const { page } = await prepareSettlement();

    assert.ok(page.text.includes('/static/manual-settlement.css'));
  });

  test('serves the settlement stylesheet through Express', async () => {
    const response = await request(app)
      .get('/static/manual-settlement.css')
      .set('Host', host)
      .expect(200);

    assert.match(response.headers['content-type'], /text\/css/);

    assert.ok(response.text.includes('.manual-settlement-page'));
  });

  test('prevents caching of private settlement information', async () => {
    const { page } = await prepareSettlement();

    assert.match(page.headers['cache-control'], /private/);
    assert.match(page.headers['cache-control'], /no-store/);
  });

  test('generates a booking-specific settlement action', async () => {
    const { form, url } = await prepareSettlement();

    assert.ok(form.includes(`action="${url}"`));
    assert.match(form, /method="post"/);
  });

  test('enables the authenticated settlement form', async () => {
    const { form } = await prepareSettlement();

    assert.doesNotMatch(form, /\bdisabled\b/);
    assert.match(form, /Confirm manual settlement/);
  });

  test('enforces the payment reference input limit', async () => {
    const { form } = await prepareSettlement();

    assert.match(form, /name="externalReference"/);
    assert.match(form, /maxlength="100"/);
    assert.match(form, /\brequired\b/);
  });

  test('excludes private payment and invoice information', async () => {
    const { page } = await prepareSettlement();

    for (const value of [
      'private-token',
      'private-gateway',
      'Private address',
      'Private customer',
      'private-other',
      'private-user',
    ]) {
      assert.ok(!page.text.includes(value));
    }
  });

  test('opening the settlement page preserves financial records', async () => {
    const { id } = await prepareSettlement();

    assert.equal((await readBooking(id)).balance_status, 'OUTSTANDING');

    assert.equal((await readSettlements(id)).length, 0);
    assert.equal((await readInvoices(id)).length, 1);
    assert.equal((await readSettlementAudit(id)).length, 0);
  });
});

describe('T-68.4 authenticated access restrictions', () => {
  test('hides settlement from the customer portal', async () => {
    const id = await outstandingBooking();

    await request(app).get(settlementUrl(id)).set('Host', customerHost).expect(404);
  });

  test('rejects an authenticated technician', async () => {
    const id = await outstandingBooking();
    const client = await agent(tech);

    await client.get(settlementUrl(id)).set('Host', host).expect(403);
  });

  test('rejects malformed booking identifiers', async () => {
    const client = await agent();

    await client.get(settlementUrl('invalid')).set('Host', host).expect(404);
  });

  test('rejects unknown booking identifiers', async () => {
    const client = await agent();

    await client.get(settlementUrl(randomUUID())).set('Host', host).expect(404);
  });

  for (const status of ['SETTLED', 'DEPOSIT_PAID', 'AWAITING_DEPOSIT']) {
    test(`rejects ${status} balances`, async () => {
      const id = await outstandingBooking();

      await pool.query('UPDATE booking SET balance_status = $1 WHERE id = $2', [status, id]);

      const client = await agent();

      await client.get(settlementUrl(id)).set('Host', host).expect(409);

      assert.equal((await readSettlements(id)).length, 0);
    });
  }

  test('ignores submitted amounts and financial state overrides', async () => {
    const { client, url } = await prepareSettlement();

    const response = await client
      .get(url)
      .set('Host', host)
      .query({
        amountPence: '1',
        balancePence: '999999',
        balanceStatus: 'SETTLED',
      })
      .expect(200);

    assert.ok(response.text.includes('\u00a354.00'));
  });
});

describe('T-68.4 NFR-SEC-08 CSRF enforcement', () => {
  test('provides a genuine settlement CSRF token', async () => {
    const { token } = await prepareSettlement();

    assert.ok(token.length > 0);
  });

  test('rejects a missing CSRF token', async () => {
    const { client, url } = await prepareSettlement();

    await client
      .post(url)
      .set('Host', host)
      .type('form')
      .send({
        externalReference: 'TILL-107',
      })
      .expect(403);
  });

  test('rejects an empty CSRF token', async () => {
    const { submit } = await prepareSettlement();

    await submit({
      _csrf: '',
      externalReference: 'TILL-107',
    }).expect(403);
  });

  test('rejects an invalid CSRF token', async () => {
    const { submit } = await prepareSettlement();

    await submit({
      _csrf: 'invalid-test-token',
      externalReference: 'TILL-107',
    }).expect(403);
  });

  test('rejects a token belonging to a different session', async () => {
    const { submit, url } = await prepareSettlement();

    const other = await agent();

    const page = await other.get(url).set('Host', host).expect(200);

    const otherToken = extractToken(extractSettlementForm(page.text));

    await submit({
      _csrf: otherToken,
      externalReference: 'TILL-107',
    }).expect(403);
  });

  test('CSRF rejection preserves booking and financial records', async () => {
    const { id, submit } = await prepareSettlement();

    const before = await readBooking(id);

    await submit({
      _csrf: 'invalid-test-token',
      externalReference: 'TILL-107',
    }).expect(403);

    assert.deepEqual(await readBooking(id), before);
    assert.equal((await readSettlements(id)).length, 0);
    assert.equal((await readInvoices(id)).length, 1);
    assert.equal((await readSettlementAudit(id)).length, 0);
  });

  test('rejects a technician even with a valid session token', async () => {
    const { id, url } = await prepareSettlement();

    const technician = await agent(tech);

    const page = await technician.get('/').set('Host', host).expect(200);

    const token = extractToken(page.text);

    await technician
      .post(url)
      .set('Host', host)
      .type('form')
      .send({
        _csrf: token,
        externalReference: 'TILL-107',
      })
      .expect(403);

    assert.equal((await readSettlements(id)).length, 0);

    assert.equal((await readBooking(id)).balance_status, 'OUTSTANDING');
  });
});

describe('T-68.4 authenticated settlement validation', () => {
  for (const [description, value] of [
    ['empty reference', ''],
    ['whitespace reference', '    '],
    ['excessive reference', 'A'.repeat(101)],
    ['embedded newline', 'TILL\n107'],
  ]) {
    test(`rejects ${description} through POST`, async () => {
      const { submit, id } = await prepareSettlement();

      const response = await submit({
        externalReference: value,
      }).expect(400);

      assert.match(response.text, /id="settlement-reference-error"/);

      assert.match(response.text, /aria-invalid="true"/);

      assert.equal((await readBooking(id)).balance_status, 'OUTSTANDING');

      assert.equal((await readSettlements(id)).length, 0);
    });
  }

  test('BR-39: rejects an omitted external reference', async () => {
    const { submit, id } = await prepareSettlement();

    const response = await submit({}).expect(400);

    assert.match(response.text, /Enter an external payment reference/);

    assert.equal((await readInvoices(id)).length, 1);
    assert.equal((await readSettlementAudit(id)).length, 0);
  });

  test('retains accessible error summary navigation', async () => {
    const { submit } = await prepareSettlement();

    const response = await submit({}).expect(400);

    assert.match(response.text, /role="alert"/);

    assert.match(response.text, /href="#field-externalReference"/);
  });

  test('preserves private caching restrictions after validation failure', async () => {
    const { submit } = await prepareSettlement();

    const response = await submit({}).expect(400);

    assert.match(response.headers['cache-control'], /no-store/);
  });

  test('retains the authoritative outstanding amount after validation failure', async () => {
    const { submit } = await prepareSettlement();

    const response = await submit({
      amountPence: '1',
      balanceStatus: 'SETTLED',
    }).expect(400);

    assert.ok(response.text.includes('\u00a354.00'));
  });

  test('retains an active CSRF-protected form after validation failure', async () => {
    const { submit } = await prepareSettlement();

    const response = await submit({}).expect(400);

    const form = extractSettlementForm(response.text);

    assert.ok(extractToken(form));
    assert.doesNotMatch(form, /\bdisabled\b/);
  });
});
