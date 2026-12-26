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
  admin,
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

describe('T-68.4 successful HTTP settlement', () => {
  test('US-BK-15: redirects after successful settlement', async () => {
    const { id, submit } = await prepareSettlement();

    const response = await submit({
      externalReference: 'COUNTER-107',
    }).expect(303);

    assert.equal(response.headers.location, `${path}/${id}`);
  });

  test('prevents caching of successful settlement responses', async () => {
    const { submit } = await prepareSettlement();

    const response = await submit({
      externalReference: 'RECEIPT-107',
    }).expect(303);

    assert.match(response.headers['cache-control'], /no-store/i);
  });

  test('BR-39: changes the outstanding balance to settled', async () => {
    const { id, submit } = await prepareSettlement();

    assert.equal((await readBooking(id)).balance_status, 'OUTSTANDING');

    await submit({
      externalReference: 'CASH-107',
    }).expect(303);

    assert.equal((await readBooking(id)).balance_status, 'SETTLED');
  });

  test('preserves the completed booking status', async () => {
    const { id, submit } = await prepareSettlement();

    await submit({
      externalReference: 'COUNTER-107',
    }).expect(303);

    assert.equal((await readBooking(id)).status, 'COMPLETED');
  });

  test('creates exactly one successful manual transaction', async () => {
    const { id, submit } = await prepareSettlement();

    await submit({
      externalReference: 'COUNTER-107',
    }).expect(303);

    const payments = await readSettlements(id);

    assert.equal(payments.length, 1);
    assert.equal(payments[0].status, 'SUCCEEDED');
    assert.equal(payments[0].type, 'MANUAL_SETTLEMENT');
  });

  test('records the authoritative outstanding amount in pence', async () => {
    const { id, submit } = await prepareSettlement();

    await submit({
      externalReference: 'COUNTER-107',
    }).expect(303);

    const [payment] = await readSettlements(id);

    assert.equal(payment.amount_pence, 5400);
  });

  test('stores the normalised external reference', async () => {
    const { id, submit } = await prepareSettlement();

    await submit({
      externalReference: '  RECEIPT-107  ',
    }).expect(303);

    const [payment] = await readSettlements(id);

    assert.equal(payment.external_reference, 'RECEIPT-107');
  });

  test('accepts the maximum 100-character reference', async () => {
    const { id, submit } = await prepareSettlement();

    const reference = 'R'.repeat(100);

    await submit({
      externalReference: reference,
    }).expect(303);

    const [payment] = await readSettlements(id);

    assert.equal(payment.external_reference, reference);
  });

  test('records the authenticated administrator identity', async () => {
    const { id, submit } = await prepareSettlement();

    await submit({
      externalReference: 'COUNTER-107',
    }).expect(303);

    const [payment] = await readSettlements(id);

    assert.equal(payment.processed_by, admin.id);
  });

  test('does not create a gateway transaction reference', async () => {
    const { id, submit } = await prepareSettlement();

    await submit({
      externalReference: 'COUNTER-107',
    }).expect(303);

    const [payment] = await readSettlements(id);

    assert.equal(payment.gateway_tx_ref, null);
    assert.equal(payment.idempotency_key, null);
  });

  test('does not associate a gateway payment token with settlement', async () => {
    const { id, submit } = await prepareSettlement();

    await submit({
      externalReference: 'COUNTER-107',
    }).expect(303);

    const [payment] = await readSettlements(id);

    assert.equal(payment.gateway_payment_token_encrypted, null);
  });

  test('ignores submitted financial amount overrides', async () => {
    const { id, submit } = await prepareSettlement();

    await submit({
      externalReference: 'COUNTER-107',
      amountPence: '1',
      balancePence: '999999',
      depositPence: '0',
      balanceStatus: 'SETTLED',
    }).expect(303);

    const [payment] = await readSettlements(id);

    assert.equal(payment.amount_pence, 5400);
    assert.equal(payment.status, 'SUCCEEDED');
  });

  test('ignores submitted administrator identity overrides', async () => {
    const { id, submit } = await prepareSettlement();

    await submit({
      externalReference: 'COUNTER-107',
      processedBy: tech.id,
      administratorId: tech.id,
      actorId: tech.id,
      role: 'TECHNICIAN',
    }).expect(303);

    const [payment] = await readSettlements(id);

    assert.equal(payment.processed_by, admin.id);
  });
});

describe('T-68.4 HTTP balance invoice generation', () => {
  test('creates exactly one additional invoice', async () => {
    const { id, submit } = await prepareSettlement();

    const before = await readInvoices(id);

    assert.equal(before.length, 1);

    await submit({
      externalReference: 'INVOICE-107',
    }).expect(303);

    const after = await readInvoices(id);

    assert.equal(after.length, 2);
  });

  test('preserves the original deposit invoice', async () => {
    const { id, submit } = await prepareSettlement();

    const [original] = await readInvoices(id);

    await submit({
      externalReference: 'INVOICE-107',
    }).expect(303);

    const invoices = await readInvoices(id);

    const deposit = invoices.find((invoice) => invoice.invoice_number === original.invoice_number);

    assert.deepEqual(deposit, original);
  });

  test('associates the balance invoice with the settlement transaction', async () => {
    const { id, submit } = await prepareSettlement();

    await submit({
      externalReference: 'INVOICE-107',
    }).expect(303);

    const [payment] = await readSettlements(id);
    const invoices = await readInvoices(id);

    const balance = invoices.find((invoice) => invoice.transaction_id === payment.id);

    assert.ok(balance);
    assert.equal(balance.booking_id, id);
    assert.equal(balance.document_type, 'INVOICE');
    assert.equal(balance.amount_pence, 5400);
  });

  test('does not issue a credit note for manual settlement', async () => {
    const { id, submit } = await prepareSettlement();

    await submit({
      externalReference: 'INVOICE-107',
    }).expect(303);

    const invoices = await readInvoices(id);

    assert.equal(invoices.length, 2);

    assert.equal(invoices.filter((invoice) => invoice.document_type === 'CREDIT_NOTE').length, 0);
  });

  test('ignores a submitted invoice number', async () => {
    const { id, submit } = await prepareSettlement();

    await submit({
      externalReference: 'INVOICE-107',
      invoiceNumber: 'FORGED-INVOICE-107',
    }).expect(303);

    const invoices = await readInvoices(id);

    assert.equal(invoices.length, 2);

    assert.ok(invoices.every((invoice) => invoice.invoice_number !== 'FORGED-INVOICE-107'));
  });
});

describe('T-68.4 HTTP settlement audit attribution', () => {
  test('BR-44: records exactly one manual settlement event', async () => {
    const { id, submit } = await prepareSettlement();

    await submit({
      externalReference: 'AUDIT-107',
    }).expect(303);

    const events = await readSettlementAudit(id);

    assert.equal(events.length, 1);
    assert.equal(events[0].entity_id, id);
  });

  test('records the authenticated administrator role and identity', async () => {
    const { id, submit } = await prepareSettlement();

    await submit({
      externalReference: 'AUDIT-107',
    }).expect(303);

    const [event] = await readSettlementAudit(id);

    assert.equal(event.actor_user_id, admin.id);
    assert.equal(event.actor_role_snapshot, 'GARAGE_ADMIN');
  });

  test('records the outstanding to settled balance transition', async () => {
    const { id, submit } = await prepareSettlement();

    await submit({
      externalReference: 'AUDIT-107',
    }).expect(303);

    const [event] = await readSettlementAudit(id);

    assert.equal(event.from_state, 'OUTSTANDING');
    assert.equal(event.to_state, 'SETTLED');
  });

  test('excludes forged audit attribution and request identifiers', async () => {
    const { id, submit } = await prepareSettlement();

    const forgedRequestId = randomUUID();

    await submit({
      externalReference: 'AUDIT-107',
      requestId: forgedRequestId,
      actorUserId: tech.id,
      actorRoleSnapshot: 'TECHNICIAN',
      fromState: 'REFUNDED',
      toState: 'CANCELLED',
    }).expect(303);

    const [event] = await readSettlementAudit(id);

    assert.ok(event.request_id);
    assert.notEqual(event.request_id, forgedRequestId);
    assert.equal(event.actor_user_id, admin.id);
    assert.equal(event.from_state, 'OUTSTANDING');
    assert.equal(event.to_state, 'SETTLED');
  });
});

describe('T-68.4 settlement confirmation and recovery', () => {
  test('returns to booking details with a success confirmation', async () => {
    const { client, submit } = await prepareSettlement();

    const response = await submit({
      externalReference: 'CONFIRM-107',
    }).expect(303);

    const detail = await client.get(response.headers.location).set('Host', host).expect(200);

    assert.match(
      detail.text,
      /<div class="flash-message" role="status">\s*Manual settlement recorded\./i,
    );
    assert.match(detail.text, /\u00a354\.00/);
  });

  test('includes the generated balance invoice in confirmation', async () => {
    const { id, client, submit } = await prepareSettlement();

    const response = await submit({
      externalReference: 'CONFIRM-107',
    }).expect(303);

    const [payment] = await readSettlements(id);

    const balance = (await readInvoices(id)).find(
      (invoice) => invoice.transaction_id === payment.id,
    );

    assert.ok(balance);

    const detail = await client.get(response.headers.location).set('Host', host).expect(200);

    assert.ok(detail.text.includes(`Balance invoice ${balance.invoice_number} issued.`));
  });

  test('displays the settlement confirmation only once', async () => {
    const { client, submit } = await prepareSettlement();

    const response = await submit({
      externalReference: 'CONFIRM-107',
    }).expect(303);

    const first = await client.get(response.headers.location).set('Host', host).expect(200);

    assert.match(
      first.text,
      /<div class="flash-message" role="status">\s*Manual settlement recorded\./i,
    );

    const second = await client.get(response.headers.location).set('Host', host).expect(200);

    assert.doesNotMatch(
      second.text,
      /<div class="flash-message" role="status">\s*Manual settlement recorded\./i,
    );

    // The permanent audit history must remain visible.
    assert.match(second.text, /<strong>Manual settlement recorded<\/strong>/i);
  });

  test('permits correction and successful retry after validation failure', async () => {
    const { id, submit } = await prepareSettlement();

    const invalid = await submit({
      externalReference: '',
    }).expect(400);

    assert.equal((await readSettlements(id)).length, 0);
    assert.equal((await readBooking(id)).balance_status, 'OUTSTANDING');

    const correctedToken = extractToken(extractSettlementForm(invalid.text));

    await submit({
      _csrf: correctedToken,
      externalReference: 'CORRECTED-107',
    }).expect(303);

    assert.equal((await readBooking(id)).balance_status, 'SETTLED');
    assert.equal((await readSettlements(id)).length, 1);
    assert.equal((await readSettlementAudit(id)).length, 1);
  });

  test('rejects reopening settlement for an already settled booking', async () => {
    const { id, client, url, submit } = await prepareSettlement();

    await submit({
      externalReference: 'CONFIRM-107',
    }).expect(303);

    await client.get(url).set('Host', host).expect(409);

    assert.equal((await readSettlements(id)).length, 1);
    assert.equal((await readInvoices(id)).length, 2);
  });
});

describe('T-68.4 duplicate HTTP settlement protection', () => {
  test('BR-39: rejects a repeated settlement submission', async () => {
    const { id, submit } = await prepareSettlement();

    await submit({
      externalReference: 'ORIGINAL-107',
    }).expect(303);

    await submit({
      externalReference: 'DUPLICATE-107',
    }).expect(409);

    const payments = await readSettlements(id);

    assert.equal(payments.length, 1);
    assert.equal(payments[0].external_reference, 'ORIGINAL-107');
    assert.equal((await readBooking(id)).balance_status, 'SETTLED');
  });

  test('replaying an identical request preserves the original transaction', async () => {
    const { id, submit } = await prepareSettlement();

    const values = {
      externalReference: 'REPLAY-107',
    };

    await submit(values).expect(303);

    const original = await readSettlements(id);

    await submit(values).expect(409);

    assert.deepEqual(await readSettlements(id), original);
  });

  test('duplicate submission preserves the complete booking record', async () => {
    const { id, submit } = await prepareSettlement();

    await submit({
      externalReference: 'BOOKING-107',
    }).expect(303);

    const original = await readBooking(id);

    await submit({
      externalReference: 'SECOND-107',
    }).expect(409);

    assert.deepEqual(await readBooking(id), original);
  });

  test('duplicate submission preserves existing invoices', async () => {
    const { id, submit } = await prepareSettlement();

    await submit({
      externalReference: 'INVOICE-107',
    }).expect(303);

    const original = await readInvoices(id);

    assert.equal(original.length, 2);

    await submit({
      externalReference: 'DUPLICATE-INVOICE-107',
    }).expect(409);

    assert.deepEqual(await readInvoices(id), original);
  });

  test('duplicate submission creates no additional settlement audit event', async () => {
    const { id, submit } = await prepareSettlement();

    await submit({
      externalReference: 'AUDIT-107',
    }).expect(303);

    const original = await readSettlementAudit(id);

    assert.equal(original.length, 1);

    await submit({
      externalReference: 'DUPLICATE-AUDIT-107',
    }).expect(409);

    assert.deepEqual(await readSettlementAudit(id), original);
  });
});

async function prepareCompetingAdministrators() {
  const id = await outstandingBooking();

  const secondAdmin = {
    id: randomUUID(),
    role: 'GARAGE_ADMIN',
  };

  await pool.query(
    `INSERT INTO app_user(id, email, role, status)
     VALUES ($1, $2, $3, 'ACTIVE')`,
    [secondAdmin.id, `${secondAdmin.id}@test.invalid`, secondAdmin.role],
  );

  await pool.query(
    `INSERT INTO staff_profile(user_id, full_name)
     VALUES ($1, $2)`,
    [secondAdmin.id, 'Second Settlement Administrator'],
  );

  const actors = [admin, secondAdmin];

  const clients = await Promise.all(actors.map((actor) => agent(actor)));

  const url = settlementUrl(id);

  const pages = await Promise.all(
    clients.map((client) => client.get(url).set('Host', host).expect(200)),
  );

  const tokens = pages.map((page) => extractToken(extractSettlementForm(page.text)));

  assert.notEqual(tokens[0], tokens[1]);

  const references = ['ADMIN-A-107', 'ADMIN-B-107'];

  function send(index) {
    return clients[index].post(url).set('Host', host).type('form').send({
      _csrf: tokens[index],
      externalReference: references[index],
    });
  }

  return {
    id,
    actors,
    references,
    send,
  };
}

async function raceSettlementRequests() {
  const context = await prepareCompetingAdministrators();

  const responses = await Promise.all([context.send(0), context.send(1)]);

  const statuses = responses.map((response) => response.status).sort((a, b) => a - b);

  assert.deepEqual(statuses, [303, 409]);

  const winnerIndex = responses.findIndex((response) => response.status === 303);

  return {
    ...context,
    responses,
    winnerIndex,
  };
}

describe('T-68.4 concurrent administrator HTTP settlement', () => {
  test('two simultaneous administrators produce one success and one conflict', async () => {
    const { id, responses, winnerIndex } = await raceSettlementRequests();

    assert.equal(responses[winnerIndex].headers.location, `${path}/${id}`);

    assert.equal((await readBooking(id)).balance_status, 'SETTLED');
  });

  test('concurrent requests create exactly one successful transaction', async () => {
    const { id } = await raceSettlementRequests();

    const payments = await readSettlements(id);

    assert.equal(payments.length, 1);
    assert.equal(payments[0].status, 'SUCCEEDED');
    assert.equal(payments[0].amount_pence, 5400);
  });

  test('records only the winning administrator payment reference', async () => {
    const { id, references, winnerIndex } = await raceSettlementRequests();

    const payments = await readSettlements(id);

    assert.equal(payments.length, 1);

    assert.equal(payments[0].external_reference, references[winnerIndex]);

    assert.notEqual(payments[0].external_reference, references[1 - winnerIndex]);
  });

  test('attributes the transaction to the winning authenticated administrator', async () => {
    const { id, actors, winnerIndex } = await raceSettlementRequests();

    const [payment] = await readSettlements(id);

    assert.equal(payment.processed_by, actors[winnerIndex].id);
  });

  test('concurrent requests create exactly one balance invoice', async () => {
    const { id } = await raceSettlementRequests();

    const [payment] = await readSettlements(id);
    const invoices = await readInvoices(id);

    assert.equal(invoices.length, 2);

    const balanceInvoices = invoices.filter((invoice) => invoice.transaction_id === payment.id);

    assert.equal(balanceInvoices.length, 1);
    assert.equal(balanceInvoices[0].amount_pence, 5400);

    assert.ok(
      invoices.some(
        (invoice) => invoice.invoice_number === 'INV-000123' && invoice.amount_pence === 600,
      ),
    );
  });

  test('concurrent requests create one correctly attributed audit event', async () => {
    const { id, actors, winnerIndex } = await raceSettlementRequests();

    const events = await readSettlementAudit(id);

    assert.equal(events.length, 1);
    assert.equal(events[0].actor_user_id, actors[winnerIndex].id);
    assert.equal(events[0].actor_role_snapshot, 'GARAGE_ADMIN');
    assert.equal(events[0].from_state, 'OUTSTANDING');
    assert.equal(events[0].to_state, 'SETTLED');
  });

  test('rejects a stale confirmation form opened before another administrator settled', async () => {
    const { id, send, actors } = await prepareCompetingAdministrators();

    await send(0).expect(303);

    const bookingBefore = await readBooking(id);
    const paymentsBefore = await readSettlements(id);
    const invoicesBefore = await readInvoices(id);
    const auditBefore = await readSettlementAudit(id);

    await send(1).expect(409);

    assert.deepEqual(await readBooking(id), bookingBefore);
    assert.deepEqual(await readSettlements(id), paymentsBefore);
    assert.deepEqual(await readInvoices(id), invoicesBefore);
    assert.deepEqual(await readSettlementAudit(id), auditBefore);

    assert.equal(paymentsBefore[0].processed_by, actors[0].id);
  });
});

describe('T-68.4 W-31 settlement navigation', () => {
  test('shows manual settlement for an outstanding balance', async () => {
    const id = await outstandingBooking();
    const client = await agent();

    const detail = await client.get(`${path}/${id}`).set('Host', host).expect(200);

    assert.match(detail.text, /Record manual settlement/);

    assert.ok(detail.text.includes(`href="${settlementUrl(id)}"`));
  });

  test('provides exactly one settlement link for the booking', async () => {
    const id = await outstandingBooking();
    const client = await agent();

    const detail = await client.get(`${path}/${id}`).set('Host', host).expect(200);

    const links = detail.text.match(/href="[^"]*\/manual-settlement"/g);

    assert.equal(links?.length, 1);
    assert.equal(links[0], `href="${settlementUrl(id)}"`);
  });

  test('opens the settlement page using the rendered booking link', async () => {
    const id = await outstandingBooking();
    const client = await agent();

    const detail = await client.get(`${path}/${id}`).set('Host', host).expect(200);

    const link = detail.text.match(/href="([^"]+\/manual-settlement)"/);

    assert.ok(link);
    assert.equal(link[1], settlementUrl(id));

    const settlement = await client.get(link[1]).set('Host', host).expect(200);

    assert.match(settlement.text, /Record manual settlement/i);
    assert.match(settlement.text, /\u00a354\.00/);

    const form = extractSettlementForm(settlement.text);

    assert.ok(extractToken(form));
  });

  test('hides settlement navigation for deposit-paid bookings', async () => {
    const id = await booking({
      status: 'CONFIRMED',
    });

    const client = await agent();

    const detail = await client.get(`${path}/${id}`).set('Host', host).expect(200);

    assert.doesNotMatch(detail.text, /Record manual settlement/);
    assert.doesNotMatch(detail.text, /\/manual-settlement/);
  });

  test('does not allow a URL parameter to expose settlement navigation', async () => {
    const id = await booking({
      status: 'CONFIRMED',
    });

    const client = await agent();

    const detail = await client
      .get(`${path}/${id}`)
      .query({
        balanceStatus: 'OUTSTANDING',
        showSettlement: 'true',
        outstandingPence: '5400',
      })
      .set('Host', host)
      .expect(200);

    assert.doesNotMatch(detail.text, /Record manual settlement/);
    assert.doesNotMatch(detail.text, /\/manual-settlement/);
  });

  test('removes settlement navigation immediately after successful payment', async () => {
    const { id, client, submit } = await prepareSettlement();

    const before = await client.get(`${path}/${id}`).set('Host', host).expect(200);

    assert.match(before.text, /Record manual settlement/);

    const result = await submit({
      externalReference: 'NAVIGATION-107',
    }).expect(303);

    const after = await client.get(result.headers.location).set('Host', host).expect(200);

    assert.doesNotMatch(after.text, /Record manual settlement/);
    assert.doesNotMatch(after.text, /\/manual-settlement/);

    assert.equal((await readBooking(id)).balance_status, 'SETTLED');
  });

  test('preserves settlement navigation after an invalid submission', async () => {
    const { id, client, submit } = await prepareSettlement();

    await submit({
      externalReference: '',
    }).expect(400);

    const detail = await client.get(`${path}/${id}`).set('Host', host).expect(200);

    assert.match(detail.text, /Record manual settlement/);

    assert.equal((await readBooking(id)).balance_status, 'OUTSTANDING');

    assert.equal((await readSettlements(id)).length, 0);
  });

  test('retains invoice and audit history alongside settlement navigation', async () => {
    const id = await outstandingBooking();
    const client = await agent();

    const detail = await client.get(`${path}/${id}`).set('Host', host).expect(200);

    assert.match(detail.text, /Record manual settlement/);
    assert.match(detail.text, /Invoices and credit notes/);
    assert.match(detail.text, /INV-000123/);
    assert.match(detail.text, /Booking history/);
    assert.match(detail.text, /Booking confirmed/i);
  });

  test('opening settlement through booking details leaves financial records unchanged', async () => {
    const id = await outstandingBooking();
    const client = await agent();

    const originalBooking = await readBooking(id);
    const originalInvoices = await readInvoices(id);
    const originalPayments = await readSettlements(id);
    const originalAudit = await readSettlementAudit(id);

    const detail = await client.get(`${path}/${id}`).set('Host', host).expect(200);

    const link = detail.text.match(/href="([^"]+\/manual-settlement)"/);

    assert.ok(link);

    await client.get(link[1]).set('Host', host).expect(200);

    assert.deepEqual(await readBooking(id), originalBooking);
    assert.deepEqual(await readInvoices(id), originalInvoices);
    assert.deepEqual(await readSettlements(id), originalPayments);
    assert.deepEqual(await readSettlementAudit(id), originalAudit);
  });
});

describe('T-68.4 payment dashboard integration', () => {
  test('W-37: settlement removes the queue link and keeps the invoice accessible', async () => {
    const { client, url, submit } = await prepareSettlement();
    const queue = () => client.get('/admin/payments').set('Host', host).expect(200);
    const before = await queue();
    assert.ok(before.text.includes('href="' + url + '">Mark settled'));
    await client.get(url).set('Host', host).expect(200);
    await submit({ externalReference: 'private-counter-reference' }).expect(303);
    const after = await queue();
    assert.doesNotMatch(after.text, /Mark settled|private-counter-reference/);
    assert.match(after.text, /No outstanding balances/);
    const link = after.text.match(/href="([^"]+)">Invoice /);
    assert.ok(link);
    const detail = await client
      .get('/admin/payments' + link[1].replaceAll('&amp;', '&').split('#')[0])
      .set('Host', host)
      .expect(200);
    assert.match(detail.text, /Invoice summary/);
    assert.doesNotMatch(detail.text, /private-counter-reference/);
  });

  test('links to W-37', async () => {
    const { page } = await prepareSettlement();

    assert.match(page.text, /href="\/admin\/payments"/);

    assert.match(page.text, /Payments and queues/);
  });

  test('provides a payments cancellation destination', async () => {
    const { page } = await prepareSettlement();

    const link = page.text.match(
      /<a\s+href="([^"]+)"\s+class="manual-settlement-return"\s*>\s*Cancel and return to payments\s*<\/a>/,
    );

    assert.ok(link);

    assert.equal(link[1], '/admin/payments');
  });

  test('returns to the queue without settling its balance', async () => {
    const { id, client, page } = await prepareSettlement();

    const original = await readBooking(id);

    const link = page.text.match(/<a\s+href="([^"]+)"\s+class="manual-settlement-return"/);

    assert.ok(link);

    const response = await client.get(link[1]).set('Host', host).expect(200);

    assert.ok(response.text.includes(id));

    assert.deepEqual(await readBooking(id), original);
    assert.equal((await readSettlements(id)).length, 0);
    assert.equal((await readSettlementAudit(id)).length, 0);
  });

  test('cancelling settlement preserves the original deposit invoice', async () => {
    const { id, client, page } = await prepareSettlement();

    const invoices = await readInvoices(id);

    const link = page.text.match(/<a\s+href="([^"]+)"\s+class="manual-settlement-return"/);

    assert.ok(link);

    await client.get(link[1]).set('Host', host).expect(200);

    assert.deepEqual(await readInvoices(id), invoices);
  });

  test('retains safe booking navigation after validation errors', async () => {
    const { id, submit } = await prepareSettlement();

    const response = await submit({
      externalReference: '',
    }).expect(400);

    assert.match(response.text, /Cancel and return to payments/);

    assert.ok(response.text.includes(`href="${path}/${id}"`));

    assert.match(response.text, /href="\/admin\/payments"/);
  });
});
