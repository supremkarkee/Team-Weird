/**
 * T-67.4 authenticated goodwill refund HTTP execution.
 *
 * US-BK-14, BR-17, BR-27, BR-44, MS-BK-09,
 * NFR-SEC-08, F/C-2.3, W-31, W-38.
 *
 * Real application, authenticated sessions and isolated
 * PostgreSQL records with a simulated payment gateway.
 */

import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { before, describe, test } from 'node:test';
import request from 'supertest';

import { admin, booking, host, path, pool } from './helpers/admin-bookings.js';

import { addHistory } from './helpers/booking-history.js';

import { signInAs } from '../../../../tests/helpers/sign-in-as.js';

const { createApp } = await import('../../../app.js');

before(async () => {
  const { rows } = await pool.query(
    `SELECT current_database() AS database_name,
            current_schema() AS schema_name`,
  );

  assert.equal(rows[0].database_name, 'garage_test');

  assert.match(rows[0].schema_name, /^admin_bookings_\d+$/);

  await pool.query('CREATE SEQUENCE IF NOT EXISTS invoice_number_seq');

  await pool.query('CREATE SEQUENCE IF NOT EXISTS credit_note_number_seq');
});

function createHttpGateway() {
  const calls = [];

  return {
    calls,

    async refund(input) {
      calls.push({ ...input });

      return {
        status: 'SUCCEEDED',
        refundRef: `rf_${randomUUID().slice(0, 12)}`,
      };
    },
  };
}

function extractRefundForm(html) {
  const match = html.match(/<form\b[^>]*class="goodwill-form"[^>]*>[\s\S]*?<\/form>/);

  assert.ok(match, 'Goodwill form missing');

  return match[0];
}

function extractRefundToken(form) {
  const match = form.match(/name="_csrf"\s+value="([^"]+)"/);

  assert.ok(match, 'CSRF token missing');

  return match[1];
}

function extractRefundSnapshot(form) {
  const match = form.match(/name="expectedRefundablePence"\s+value="([0-9]+)"/);

  assert.ok(match, 'Financial comparison snapshot missing');

  return match[1];
}

async function prepareExecution({ status = 'COMPLETED', gateway = createHttpGateway() } = {}) {
  const id = await booking({ status });

  await addHistory(id);

  const app = createApp({
    paymentDeps: { gateway },
  });

  const client = await signInAs(request.agent(app), admin);

  const url = `${path}/${id}/goodwill-refund`;

  const page = await client.get(url).set('Host', host).expect(200);

  const form = extractRefundForm(page.text);

  const token = extractRefundToken(form);

  const snapshot = extractRefundSnapshot(form);

  function submit(overrides = {}) {
    return client
      .post(url)
      .set('Host', host)
      .type('form')
      .send({
        _csrf: token,
        refundPercent: '50',
        reason: 'Customer service adjustment',
        expectedRefundablePence: snapshot,
        ...overrides,
      });
  }

  return {
    id,
    client,
    app,
    url,
    page,
    form,
    token,
    snapshot,
    gateway,
    submit,
  };
}

async function readHttpRefunds(id) {
  const { rows } = await pool.query(
    `SELECT *
     FROM payment_transaction
     WHERE booking_id = $1
       AND type = 'SERVICE_REFUND'
     ORDER BY idempotency_key`,
    [id],
  );

  return rows;
}

async function readHttpDocuments(id, type) {
  const { rows } = await pool.query(
    `SELECT *
     FROM invoice
     WHERE booking_id = $1
       AND document_type = $2
     ORDER BY invoice_number`,
    [id, type],
  );

  return rows;
}

async function readHttpBooking(id) {
  const { rows } = await pool.query('SELECT * FROM booking WHERE id = $1', [id]);

  return rows[0];
}

async function readHttpAudit() {
  const { rows } = await pool.query(
    `SELECT *
     FROM audit_event
     WHERE action = 'TRANSACTION_STARTED'`,
  );

  return rows;
}

describe('T-67.4 authenticated financial presentation', () => {
  test('retrieves the stored deposit as refundable gateway funds', async () => {
    const { page, snapshot } = await prepareExecution();

    assert.equal(snapshot, '600');
    assert.ok(page.text.includes('\u00a36.00'));
  });

  test('enables refund confirmation for available gateway funds', async () => {
    const { form } = await prepareExecution();

    const button = form.match(/<button\b[^>]*class="goodwill-submit"[^>]*>/);

    assert.ok(button);

    assert.doesNotMatch(button[0], /\bdisabled\b/);
  });

  test('opening the refund interface does not contact the gateway', async () => {
    const { gateway, id } = await prepareExecution();

    assert.equal(gateway.calls.length, 0);
    assert.equal((await readHttpRefunds(id)).length, 0);
  });

  test('excludes stored gateway credentials from the interface', async () => {
    const { page } = await prepareExecution();

    assert.doesNotMatch(page.text, /private-gateway/);
    assert.doesNotMatch(page.text, /private-token/);
  });
});

describe('T-67.4 authenticated successful refund execution', () => {
  test('US-BK-14: redirects to booking details after successful refund', async () => {
    const { id, submit } = await prepareExecution();

    const response = await submit().expect(303);

    assert.equal(response.headers.location, `${path}/${id}`);
  });

  test('submits the correct refund amount to the original charge', async () => {
    const { id, submit, gateway } = await prepareExecution();

    await submit().expect(303);

    assert.equal(gateway.calls.length, 1);

    const [call] = gateway.calls;

    assert.equal(call.bookingId, id);
    assert.equal(call.type, 'SERVICE_REFUND');
    assert.equal(call.amountPence, 300);
    assert.equal(call.chargeRef, 'private-gateway');
  });

  test('creates one successful refund transaction', async () => {
    const { id, submit } = await prepareExecution();

    await submit().expect(303);

    const refunds = await readHttpRefunds(id);

    assert.equal(refunds.length, 1);
    assert.equal(refunds[0].status, 'SUCCEEDED');
    assert.equal(refunds[0].amount_pence, 300);
  });

  test('persists the authenticated administrator identity', async () => {
    const { id, submit } = await prepareExecution();

    await submit().expect(303);

    const [refund] = await readHttpRefunds(id);

    assert.equal(refund.processed_by, admin.id);
  });

  test('persists the normalised administrator reason', async () => {
    const { id, submit } = await prepareExecution();

    await submit({
      reason: '  Workshop service adjustment  ',
    }).expect(303);

    const [refund] = await readHttpRefunds(id);

    assert.equal(refund.reason, 'Workshop service adjustment');
  });

  test('supports a complete refund of the collected deposit', async () => {
    const { id, submit, gateway } = await prepareExecution();

    await submit({
      refundPercent: '100',
    }).expect(303);

    assert.equal(gateway.calls.length, 1);
    assert.equal(gateway.calls[0].amountPence, 600);

    const [refund] = await readHttpRefunds(id);

    assert.equal(refund.amount_pence, 600);
  });

  test('supports the minimum one percent refund', async () => {
    const { submit, gateway } = await prepareExecution();

    await submit({
      refundPercent: '1',
    }).expect(303);

    assert.equal(gateway.calls[0].amountPence, 6);
  });

  test('preserves original booking status and balance status', async () => {
    const { id, submit } = await prepareExecution();

    const before = await readHttpBooking(id);

    await submit().expect(303);

    const after = await readHttpBooking(id);

    assert.equal(after.status, before.status);
    assert.equal(after.balance_status, before.balance_status);
    assert.equal(after.balance_pence, before.balance_pence);
    assert.equal(after.deposit_pence, before.deposit_pence);
  });

  test('preserves private cache controls after refund execution', async () => {
    const { submit } = await prepareExecution();

    const response = await submit().expect(303);

    assert.match(response.headers['cache-control'], /no-store/);
  });
});

describe('T-67.4 authenticated financial document integrity', () => {
  test('generates one credit note for the successful refund', async () => {
    const { id, submit } = await prepareExecution();

    await submit().expect(303);

    const notes = await readHttpDocuments(id, 'CREDIT_NOTE');

    assert.equal(notes.length, 1);
    assert.equal(notes[0].amount_pence, 300);
    assert.match(notes[0].invoice_number, /^CN-/);
  });

  test('links the credit note to the refund transaction', async () => {
    const { id, submit } = await prepareExecution();

    await submit().expect(303);

    const [refund] = await readHttpRefunds(id);

    const [note] = await readHttpDocuments(id, 'CREDIT_NOTE');

    assert.equal(note.transaction_id, refund.id);
    assert.equal(note.booking_id, id);
  });

  test('preserves the original deposit invoice', async () => {
    const { id, submit } = await prepareExecution();

    const original = await readHttpDocuments(id, 'INVOICE');

    await submit().expect(303);

    assert.deepEqual(await readHttpDocuments(id, 'INVOICE'), original);
  });

  test('creates a correctly attributed refund audit event', async () => {
    const { submit } = await prepareExecution();

    await submit().expect(303);

    const events = await readHttpAudit();

    assert.equal(events.length, 1);
    assert.equal(events[0].actor_user_id, admin.id);
    assert.equal(events[0].actor_role_snapshot, 'GARAGE_ADMIN');

    assert.equal(events[0].reason, 'Customer service adjustment');

    assert.ok(events[0].request_id);
  });

  test('rejects forged audit attribution through form field exclusion', async () => {
    const { submit, id } = await prepareExecution();

    const forgedId = randomUUID();

    await submit({
      actorUserId: forgedId,
      processedBy: forgedId,
      administratorId: forgedId,
      requestId: forgedId,
      role: 'TECHNICIAN',
    }).expect(303);

    const [refund] = await readHttpRefunds(id);
    const [event] = await readHttpAudit();

    assert.equal(refund.processed_by, admin.id);
    assert.equal(event.actor_user_id, admin.id);
    assert.notEqual(event.request_id, forgedId);
  });

  test('ignores submitted financial and payment destination overrides', async () => {
    const { submit, gateway } = await prepareExecution();

    await submit({
      amountPence: '999999',
      refundAmountPence: '1',
      gatewayReference: 'FORGED',
      paymentToken: 'FORGED',
      refundDestination: 'FORGED',
      collectedPence: '999999',
    }).expect(303);

    assert.equal(gateway.calls.length, 1);
    assert.equal(gateway.calls[0].amountPence, 300);
    assert.equal(gateway.calls[0].chargeRef, 'private-gateway');
  });
});

describe('T-67.4 administrator confirmation and financial refresh', () => {
  test('displays successful refund confirmation on booking details', async () => {
    const { client, submit } = await prepareExecution();

    const response = await submit().expect(303);

    const detail = await client.get(response.headers.location).set('Host', host).expect(200);

    assert.match(detail.text, /Goodwill refund completed\./);

    assert.ok(detail.text.includes('\u00a33.00'));
  });

  test('consumes refund confirmation only once', async () => {
    const { client, submit, gateway } = await prepareExecution();

    const response = await submit().expect(303);

    const first = await client.get(response.headers.location).set('Host', host).expect(200);

    assert.match(first.text, /Goodwill refund completed\./);

    const second = await client.get(response.headers.location).set('Host', host).expect(200);

    assert.doesNotMatch(second.text, /Goodwill refund completed\./);

    assert.equal(gateway.calls.length, 1);
  });

  test('refreshes the financial snapshot after a partial refund', async () => {
    const { client, url, submit } = await prepareExecution();

    await submit().expect(303);

    const page = await client.get(url).set('Host', host).expect(200);

    const form = extractRefundForm(page.text);

    assert.equal(extractRefundSnapshot(form), '300');
    assert.ok(page.text.includes('\u00a33.00'));
  });

  test('disables refund submission after all funds are refunded', async () => {
    const { client, url, submit } = await prepareExecution();

    await submit({
      refundPercent: '100',
    }).expect(303);

    const page = await client.get(url).set('Host', host).expect(200);

    const form = extractRefundForm(page.text);

    assert.equal(extractRefundSnapshot(form), '0');

    assert.match(form, /<button\b[^>]*\bdisabled\b[^>]*>/);
  });
});

function createUnsuccessfulGateway(mode) {
  const calls = [];

  return {
    calls,

    async refund(input) {
      calls.push({ ...input });

      if (mode === 'timeout') {
        const error = new Error('Synthetic gateway timeout');
        error.code = 'ETIMEDOUT';
        throw error;
      }

      return {
        status: 'FAILED',
        failureCode: 'refund_failed',
      };
    },
  };
}

describe('T-67.4 HTTP pending refund protection', () => {
  for (const mode of ['declined', 'timeout']) {
    test(`${mode}: redirects without reporting successful payment`, async () => {
      const gateway = createUnsuccessfulGateway(mode);

      const { client, submit, id } = await prepareExecution({
        gateway,
      });

      const response = await submit().expect(303);

      assert.equal(response.headers.location, `${path}/${id}`);

      const detail = await client.get(response.headers.location).set('Host', host).expect(200);

      assert.match(detail.text, /Refund pending\./i);

      assert.match(detail.text, /Do not submit the same refund again/i);

      assert.doesNotMatch(detail.text, /Goodwill refund completed\./i);

      assert.equal(gateway.calls.length, 1);
    });

    test(`${mode}: preserves the correct unresolved transaction status`, async () => {
      const gateway = createUnsuccessfulGateway(mode);

      const { id, submit } = await prepareExecution({
        gateway,
      });

      await submit().expect(303);

      const refunds = await readHttpRefunds(id);

      assert.equal(refunds.length, 1);
      assert.equal(refunds[0].amount_pence, 300);

      assert.equal(refunds[0].status, mode === 'timeout' ? 'PENDING' : 'FAILED');

      assert.equal(gateway.calls.length, 1);
    });

    test(`${mode}: does not create an unearned credit note`, async () => {
      const gateway = createUnsuccessfulGateway(mode);

      const { id, submit } = await prepareExecution({
        gateway,
      });

      await submit().expect(303);

      assert.equal((await readHttpDocuments(id, 'CREDIT_NOTE')).length, 0);

      assert.equal((await readHttpDocuments(id, 'INVOICE')).length, 1);
    });

    test(`${mode}: reserves pending funds on the refreshed refund page`, async () => {
      const gateway = createUnsuccessfulGateway(mode);

      const { client, url, submit } = await prepareExecution({
        gateway,
      });

      await submit().expect(303);

      const page = await client.get(url).set('Host', host).expect(200);

      const form = extractRefundForm(page.text);

      assert.equal(extractRefundSnapshot(form), '300');

      assert.match(page.text, /Refund pending/i);

      assert.match(page.text, /Do not submit the same refund again/i);

      assert.ok(page.text.includes('\u00a33.00'));

      assert.equal(gateway.calls.length, 1);
    });

    test(`${mode}: refreshing booking details never resends a refund`, async () => {
      const gateway = createUnsuccessfulGateway(mode);

      const { client, submit, id } = await prepareExecution({
        gateway,
      });

      await submit().expect(303);

      for (let index = 0; index < 3; index += 1) {
        await client.get(`${path}/${id}`).set('Host', host).expect(200);
      }

      assert.equal(gateway.calls.length, 1);
      assert.equal((await readHttpRefunds(id)).length, 1);
    });

    test(`${mode}: stale form resubmission cannot repeat a pending refund`, async () => {
      const gateway = createUnsuccessfulGateway(mode);

      const { submit, id } = await prepareExecution({
        gateway,
      });

      await submit().expect(303);

      await submit().expect(409);

      assert.equal(gateway.calls.length, 1);
      assert.equal((await readHttpRefunds(id)).length, 1);
      assert.equal((await readHttpAudit()).length, 1);
    });

    test(`${mode}: preserves the original booking and deposit invoice`, async () => {
      const gateway = createUnsuccessfulGateway(mode);

      const { submit, id } = await prepareExecution({
        gateway,
      });

      const originalBooking = await readHttpBooking(id);

      const originalInvoices = await readHttpDocuments(id, 'INVOICE');

      await submit().expect(303);

      assert.deepEqual(await readHttpBooking(id), originalBooking);

      assert.deepEqual(await readHttpDocuments(id, 'INVOICE'), originalInvoices);
    });
  }
});

describe('T-67.4 HTTP duplicate refund prevention', () => {
  test('BR-17: rejects an identical successful refund submission', async () => {
    const { submit, gateway, id } = await prepareExecution();

    await submit().expect(303);

    await submit().expect(409);

    assert.equal(gateway.calls.length, 1);
    assert.equal((await readHttpRefunds(id)).length, 1);
  });

  test('rejects a stale balance even when the percentage changes', async () => {
    const { submit, gateway, id } = await prepareExecution();

    await submit().expect(303);

    await submit({
      refundPercent: '10',
    }).expect(409);

    assert.equal(gateway.calls.length, 1);

    const [refund] = await readHttpRefunds(id);

    assert.equal(refund.amount_pence, 300);
  });

  test('rejects a forged expected refundable balance before gateway access', async () => {
    const { submit, gateway, id } = await prepareExecution();

    await submit({
      expectedRefundablePence: '999999',
    }).expect(409);

    assert.equal(gateway.calls.length, 0);
    assert.equal((await readHttpRefunds(id)).length, 0);
    assert.equal((await readHttpAudit()).length, 0);
  });

  test('duplicate submissions preserve existing credit notes', async () => {
    const { submit, id } = await prepareExecution();

    await submit().expect(303);

    const original = await readHttpDocuments(id, 'CREDIT_NOTE');

    await submit().expect(409);

    assert.deepEqual(await readHttpDocuments(id, 'CREDIT_NOTE'), original);
  });

  test('duplicate submissions preserve original audit history', async () => {
    const { submit } = await prepareExecution();

    await submit().expect(303);

    const original = await readHttpAudit();

    await submit().expect(409);

    assert.deepEqual(await readHttpAudit(), original);
  });

  test('permits a new refund using a freshly retrieved balance', async () => {
    const { submit, client, url, gateway, id } = await prepareExecution();

    await submit().expect(303);

    const page = await client.get(url).set('Host', host).expect(200);

    const form = extractRefundForm(page.text);

    const snapshot = extractRefundSnapshot(form);

    assert.equal(snapshot, '300');

    await submit({
      _csrf: extractRefundToken(form),
      refundPercent: '25',
      reason: 'Separate approved adjustment',
      expectedRefundablePence: snapshot,
    }).expect(303);

    assert.equal(gateway.calls.length, 2);

    const refunds = await readHttpRefunds(id);

    assert.equal(refunds.length, 2);

    assert.equal(
      refunds.reduce((total, refund) => total + refund.amount_pence, 0),
      450,
    );

    assert.notEqual(refunds[0].idempotency_key, refunds[1].idempotency_key);
  });
});

async function competingHttpRefunds() {
  const context = await prepareExecution();

  const secondAdmin = {
    id: randomUUID(),
    role: 'GARAGE_ADMIN',
  };

  await pool.query(
    `INSERT INTO app_user(id, email, role, status)
     VALUES ($1, $2, 'GARAGE_ADMIN', 'ACTIVE')`,
    [secondAdmin.id, `${secondAdmin.id}@test.invalid`],
  );

  await pool.query(
    `INSERT INTO staff_profile(user_id, full_name)
     VALUES ($1, $2)`,
    [secondAdmin.id, 'Second Goodwill Administrator'],
  );

  const secondClient = await signInAs(request.agent(context.app), secondAdmin);

  const secondPage = await secondClient.get(context.url).set('Host', host).expect(200);

  const secondForm = extractRefundForm(secondPage.text);

  const secondToken = extractRefundToken(secondForm);

  const secondSnapshot = extractRefundSnapshot(secondForm);

  assert.notEqual(context.token, secondToken);
  assert.equal(context.snapshot, secondSnapshot);

  const responses = await Promise.all([
    context.submit({
      refundPercent: '60',
      reason: 'First administrator adjustment',
    }),

    secondClient.post(context.url).set('Host', host).type('form').send({
      _csrf: secondToken,
      refundPercent: '60',
      reason: 'Second administrator adjustment',
      expectedRefundablePence: secondSnapshot,
    }),
  ]);

  assert.deepEqual(
    responses.map((response) => response.status).sort((a, b) => a - b),
    [303, 409],
  );

  const winnerIndex = responses.findIndex((response) => response.status === 303);

  return {
    ...context,
    actors: [admin, secondAdmin],
    winnerIndex,
    responses,
  };
}

describe('T-67.4 concurrent authenticated HTTP refunds', () => {
  test('EC-15: competing administrators produce one successful refund', async () => {
    const { id, gateway, responses, winnerIndex } = await competingHttpRefunds();

    assert.equal(gateway.calls.length, 1);

    assert.equal(responses[winnerIndex].headers.location, `${path}/${id}`);

    const refunds = await readHttpRefunds(id);

    assert.equal(refunds.length, 1);
    assert.equal(refunds[0].amount_pence, 360);
    assert.equal(refunds[0].status, 'SUCCEEDED');
  });

  test('attributes the refund to the winning authenticated administrator', async () => {
    const { id, actors, winnerIndex } = await competingHttpRefunds();

    const [refund] = await readHttpRefunds(id);

    assert.equal(refund.processed_by, actors[winnerIndex].id);

    assert.equal(
      refund.reason,
      winnerIndex === 0 ? 'First administrator adjustment' : 'Second administrator adjustment',
    );
  });

  test('concurrent HTTP refunds produce one credit note', async () => {
    const { id } = await competingHttpRefunds();

    const notes = await readHttpDocuments(id, 'CREDIT_NOTE');

    assert.equal(notes.length, 1);
    assert.equal(notes[0].amount_pence, 360);
  });

  test('concurrent HTTP refunds preserve winning audit attribution', async () => {
    const { actors, winnerIndex } = await competingHttpRefunds();

    const events = await readHttpAudit();

    assert.equal(events.length, 1);

    assert.equal(events[0].actor_user_id, actors[winnerIndex].id);

    assert.equal(events[0].actor_role_snapshot, 'GARAGE_ADMIN');
  });

  test('concurrent HTTP refunds preserve the remaining financial cap', async () => {
    const { client, url, gateway } = await competingHttpRefunds();

    const page = await client.get(url).set('Host', host).expect(200);

    const form = extractRefundForm(page.text);

    assert.equal(extractRefundSnapshot(form), '240');

    assert.ok(page.text.includes('\u00a32.40'));

    assert.equal(gateway.calls.length, 1);
  });
});
