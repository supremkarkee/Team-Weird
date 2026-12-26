import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { after, beforeEach, test } from 'node:test';
import request from 'supertest';
import { createOwnSchema } from '../../bookings/tests/helpers/own-schema.js';
import { signInAs } from '../../../../tests/helpers/sign-in-as.js';
import { ensureGarageConfig } from '../../../../tests/helpers/garage-config.js';

const own = await createOwnSchema('t69_payments', [
  'app_user',
  'session',
  'audit_event',
  'security_event',
  'booking',
  'payment_transaction',
  'invoice',
  'garage_config',
]);
const { pool } = await import('../../../shared/db.js');
const { createApp } = await import('../../../app.js');
const { getPayments } = await import('../payments-service.js');
await pool.query('CREATE SEQUENCE IF NOT EXISTS invoice_number_seq');
await pool.query('CREATE SEQUENCE IF NOT EXISTS credit_note_number_seq');
const app = createApp();
const staff = new URL(process.env.STAFF_BASE_URL).host;
const customer = new URL(process.env.APP_BASE_URL).host;

after(async () => {
  await pool.end();
  await own.drop();
});

beforeEach(async () => {
  assert.equal(
    (await pool.query("SELECT current_setting('search_path') AS path")).rows[0].path,
    own.schema,
  );
  await pool.query(
    'TRUNCATE audit_event, app_user, session, security_event, booking, invoice, payment_transaction',
  );
  await ensureGarageConfig(pool.query.bind(pool));
});

async function signedIn(role = 'GARAGE_ADMIN') {
  const user = { id: randomUUID(), role };
  await pool.query(
    "INSERT INTO app_user(id,email,role,status,email_verified_at) VALUES ($1,$2,$3,'ACTIVE',now())",
    [user.id, user.id + '@test.invalid', role],
  );
  return signInAs(request.agent(app), user);
}

async function booking(
  offset,
  hour,
  registration,
  service,
  status = 'CONFIRMED',
  balance = 'DEPOSIT_PAID',
) {
  const { rows } = await pool.query(
    `
    WITH slot AS (
      SELECT (now() AT TIME ZONE 'Europe/London')::date + $1::int AS day
    ), times AS (
      SELECT day, (day + make_time($2,0,0)) AT TIME ZONE 'Europe/London' AS start_at FROM slot
    )
    INSERT INTO booking (customer_id, vehicle_id, created_by, service_type_id,
      service_name_snapshot, duration_minutes_snapshot, price_pence_snapshot, deposit_pence,
      balance_pence, registration_snapshot, day, start_at, end_at, bay_number, technician_id,
      status, balance_status)
    SELECT $3, gen_random_uuid(), $3, gen_random_uuid(), $4, 60, 6000, 600, 5400, $5,
      day, start_at, start_at + interval '1 hour', 1, gen_random_uuid(), $6, $7 FROM times
    RETURNING id, technician_id`,
    [offset, hour, randomUUID(), service, registration, status, balance],
  );
  return rows[0];
}

const path = '/admin/payments';
async function populated({ withInvoice = true } = {}) {
  const past = await booking(-1, 10, 'EX69 DUE', 'Full service', 'COMPLETED', 'OUTSTANDING');
  const deposit = randomUUID();
  await pool.query(
    `
    INSERT INTO payment_transaction(id, booking_id, type, status, amount_pence,
      idempotency_key, gateway_tx_ref, gateway_payment_token_encrypted, completed_at)
    VALUES ($1,$2,'DEPOSIT','SUCCEEDED',600,$3,'private-gateway','private-token',now())`,
    [deposit, past.id, randomUUID()],
  );
  await pool.query(
    `
    INSERT INTO payment_transaction(booking_id, type, status, amount_pence, idempotency_key,
      refunds_transaction_id, reason, last_error_code, completed_at)
    VALUES ($1,'DEPOSIT_REFUND','FAILED',600,$2,$3,'private-reason','private-code',now())`,
    [past.id, randomUUID(), deposit],
  );

  if (!withInvoice) return { bookingId: past.id };
  const { rows } = await pool.query(
    "INSERT INTO invoice(invoice_number,document_type,transaction_id,booking_id,customer_name_snapshot,billing_address_snapshot,registration_snapshot,service_name_snapshot,amount_pence) VALUES ('INV-000123','INVOICE',$1,$2,'private-name','private-address','EX69 DUE','Full service',600) RETURNING id",
    [deposit, past.id],
  );
  return { bookingId: past.id, document: rows[0].id };
}
test('W-37: empty lists are explicit and no payment action is offered', async () => {
  const agent = await signedIn();
  const { text } = await agent
    .get(path)
    .set('Host', staff)
    .expect(200)
    .expect('Cache-Control', /no-store/);
  for (const message of ['No transactions', 'No outstanding balances', 'No failed refunds'])
    assert.ok(text.includes(message));
  assert.doesNotMatch(text, /Mark settled|Record external refund/);
  assert.doesNotMatch(text, /action="\/admin\/payments/);
});

test('US-GAD-02: real queues, transaction order, linked invoice and no payment secrets', async () => {
  const { bookingId, document } = await populated();
  const agent = await signedIn();
  const { text } = await agent.get(path).set('Host', staff).expect(200);
  assert.match(
    text,
    /Deposit refund[\s\S]*Failed[\s\S]*Not issued[\s\S]*Deposit[\s\S]*Succeeded[\s\S]*£6.00/,
  );
  assert.match(
    text,
    /Outstanding balances[\s\S]*£54.00[\s\S]*Failed refunds[\s\S]*Deposit refund[\s\S]*£6.00/,
  );
  assert.ok(
    text.includes(`href="/admin/bookings/${bookingId}/manual-settlement">Mark settled</a>`),
  );
  assert.match(text, /Record external refund/);
  const link = text
    .match(/href="([^"]+)">Invoice INV-000123/)[1]
    .replaceAll('&amp;', '&')
    .split('#')[0];
  assert.equal(link, path + '?page=1&booking=' + bookingId + '&document=' + document);
  const detail = await agent.get(link).set('Host', staff).expect(200);
  assert.match(detail.text, /Invoice summary · INV-000123/);
  assert.doesNotMatch(text + detail.text, /private-|gateway_payment_token|idempotency_key/);
  await agent.get(link.replace(bookingId, randomUUID())).set('Host', staff).expect(404);
});

test('W-37: reject guests, non-admin staff and the customer portal', async () => {
  await populated();
  await request(app).get(path).set('Host', staff).expect(403);
  for (const role of ['TECHNICIAN', 'TECH_ADMIN', 'SUPER_ADMIN', 'CUSTOMER']) {
    const agent = await signedIn(role);
    const result = await agent
      .get(path + '?role=GARAGE_ADMIN')
      .set('Host', role === 'CUSTOMER' ? customer : staff)
      .expect(role === 'CUSTOMER' ? 404 : 403);
    assert.doesNotMatch(result.text, /INV-000123|private-/);
    await assert.rejects(getPayments({}, { role, id: randomUUID() }, pool), {
      name: 'ForbiddenError',
    });
  }
});

test('W-37: malformed pagination and incomplete document selectors are refused', async () => {
  const agent = await signedIn();
  for (const q of ['page=-1', 'page=0', 'page=1&page=2', 'booking=' + randomUUID(), 'document=bad'])
    await agent
      .get(path + '?' + q)
      .set('Host', staff)
      .expect(400);
});

test('W-37: dependency failures never look like empty queues', async (t) => {
  const agent = await signedIn();
  t.mock.method(console, 'error', () => {});
  await pool.query('ALTER TABLE invoice RENAME TO unavailable_invoice');
  try {
    const { text } = await agent.get(path).set('Host', staff).expect(500);
    assert.doesNotMatch(
      text,
      /No transactions|No failed refunds|unavailable_invoice|payment_transaction/,
    );
  } finally {
    await pool.query('ALTER TABLE unavailable_invoice RENAME TO invoice');
  }
});
test('W-37: a credit note opens the correct summary; older transactions remain reachable', async () => {
  const { bookingId } = await populated();
  const agent = await signedIn();
  await pool.query(
    "UPDATE payment_transaction SET status='SUCCEEDED',gateway_tx_ref='private-refund',last_error_code=null WHERE type='DEPOSIT_REFUND'",
  );
  await pool.query(
    "INSERT INTO invoice(invoice_number,document_type,transaction_id,booking_id,customer_name_snapshot,billing_address_snapshot,registration_snapshot,service_name_snapshot,amount_pence) SELECT 'CN-000123','CREDIT_NOTE',id,booking_id,'private-name','private-address','EX69 DUE','Full service',600 FROM payment_transaction WHERE type='DEPOSIT_REFUND'",
  );
  const first = await agent.get(path).set('Host', staff).expect(200);
  const link = first.text
    .match(/href="([^"]+)">Credit note CN-000123/)[1]
    .replaceAll('&amp;', '&')
    .split('#')[0];
  const detail = await agent.get(link).set('Host', staff).expect(200);
  assert.match(detail.text, /Credit note summary · CN-000123/);
  assert.match(detail.text, /No failed refunds/);
  assert.doesNotMatch(detail.text, /private-/);
  await pool.query(
    "INSERT INTO payment_transaction(booking_id,type,status,amount_pence,idempotency_key,last_error_code,completed_at) SELECT $1,'BALANCE','FAILED',5400,gen_random_uuid(),'private-code',now() FROM generate_series(1,50)",
    [bookingId],
  );
  const recent = await agent.get(path).set('Host', staff).expect(200);
  assert.match(recent.text, /href="\/admin\/payments\?page=2">Next/);
  assert.doesNotMatch(recent.text, /CN-000123|private-/);
  const older = await agent
    .get(path + '?page=2')
    .set('Host', staff)
    .expect(200);
  assert.match(older.text, /CN-000123[\s\S]*INV-000123[\s\S]*Previous/);
});

test('W-37: only a CSRF-protected admin can replace a failed refund and open its credit note', async () => {
  await populated();
  const agent = await signedIn();
  const { text } = await agent.get(path).set('Host', staff).expect(200);
  const url = text.match(/action="([^"]+external-refund)"/)[1];
  const _csrf = text.match(/name="_csrf" value="([^"]+)"/)[1];
  const post = (body) => agent.post(url).set('Host', staff).type('form').send(body);
  const externalReference = 'private-offline';
  await post({ externalReference }).expect(403);
  await post({ _csrf: 'wrong', externalReference }).expect(403);
  const tech = await signedIn('TECHNICIAN');
  const page = await tech.get('/').set('Host', staff);
  const token = page.text.match(/name="_csrf" value="([^"]+)"/)[1];
  await tech
    .post(url)
    .set('Host', staff)
    .type('form')
    .send({ _csrf: token, externalReference })
    .expect(403);
  await post({ _csrf, externalReference: ' ' })
    .expect(400)
    .expect(/Enter a reference/);
  await post({ _csrf, externalReference, amountPence: 1, role: 'CUSTOMER' })
    .expect(303)
    .expect('Location', path);
  const updated = await agent.get(path).set('Host', staff).expect(200);
  const [, creditNoteNumber] = updated.text.match(/>Credit note (CN-\d{6})<\/a>/);
  assert.ok(
    updated.text.includes(
      `role="status">External refund recorded. Credit note: ${creditNoteNumber}.</div>`,
    ),
  );
  assert.match(updated.text, /No failed refunds/);
  assert.doesNotMatch(updated.text, /private-|Record external refund/);
  const link = updated.text
    .match(/href="([^"]+)">Credit note /)[1]
    .replaceAll('&amp;', '&')
    .split('#')[0];
  const note = await agent.get(link).set('Host', staff).expect(200);
  assert.match(note.text, /Credit note summary/);
  assert.doesNotMatch(note.text, /private-/);
  const conflict = await post({ _csrf, externalReference }).expect(409);
  assert.match(
    conflict.text,
    /role="alert">This refund is no longer eligible or has already been recorded\.<\/div>/,
  );
  assert.match(conflict.text, /No failed refunds/);
  assert.ok(conflict.text.includes(`href="${link.replaceAll('&', '&amp;')}#document"`));
  assert.doesNotMatch(conflict.text, /private-|not_in_queue|Record external refund/);
  assert.equal(
    (
      await pool.query('SELECT amount_pence FROM payment_transaction WHERE external_reference=$1', [
        externalReference,
      ])
    ).rows[0].amount_pence,
    600,
  );
});

test('W-37: an external refund without a credit note gets a generic confirmation', async () => {
  await populated({ withInvoice: false });
  const agent = await signedIn();
  const { text } = await agent.get(path).set('Host', staff).expect(200);
  const [, url] = text.match(/action="([^"]+external-refund)"/);
  const [, _csrf] = text.match(/name="_csrf" value="([^"]+)"/);
  await agent
    .post(url)
    .set('Host', staff)
    .type('form')
    .send({ _csrf, externalReference: 'private-offline-no-invoice' })
    .expect(303)
    .expect('Location', path);
  const updated = await agent.get(path).set('Host', staff).expect(200);
  assert.match(updated.text, /role="status">External refund recorded\.<\/div>/);
  assert.match(updated.text, /No failed refunds/);
  assert.doesNotMatch(updated.text, /Credit note|private-|Record external refund/);
});
