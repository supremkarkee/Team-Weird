/**
 * T-67.4 / US-BK-14 / BR-17 / BR-27 / BR-44 / F/C-2.3.
 *
 * PostgreSQL integration through the operations goodwill action
 * and the public T-64 payments interface.
 *
 * Uses an isolated test schema and a simulated gateway.
 */

import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { after, beforeEach, describe, test } from 'node:test';

import { createOwnSchema } from '../../bookings/tests/helpers/own-schema.js';

const tables = [
  'app_user',
  'customer_profile',
  'staff_profile',
  'vehicle',
  'bay',
  'calendar_day',
  'booking',
  'payment_transaction',
  'invoice',
  'audit_event',
];

const own = await createOwnSchema('t67_goodwill', tables, {
  sequences: ['invoice_number_seq', 'credit_note_number_seq'],
});

const { pool } = await import('../../../shared/db.js');

const { ConflictError, ForbiddenError, ValidationError } =
  await import('../../../shared/errors.js');

const { recordGoodwillRefund } = await import('../goodwill-action.js');

const { getGoodwillFinancials } = await import('../goodwill-financials.js');

const payments = await import('../../payments/index.js');

const admin = {
  id: randomUUID(),
  role: 'GARAGE_ADMIN',
};

const secondAdmin = {
  id: randomUUID(),
  role: 'GARAGE_ADMIN',
};

after(async () => {
  await pool.end();
  await own.drop();
});

beforeEach(async () => {
  const { rows } = await pool.query(
    'SELECT current_database() AS database_name, current_schema() AS schema_name',
  );

  assert.equal(rows[0].database_name, 'garage_test');
  assert.equal(rows[0].schema_name, own.schema);

  await pool.query(`TRUNCATE ${tables.join(', ')}`);

  for (const actor of [admin, secondAdmin]) {
    await pool.query(
      `INSERT INTO app_user (id, email, role, status)
       VALUES ($1, $2, 'GARAGE_ADMIN', 'ACTIVE')`,
      [actor.id, `${actor.id}@test.invalid`],
    );
  }
});

function createGateway({ decline = false } = {}) {
  const calls = [];

  return {
    calls,

    async refund(input) {
      calls.push({ ...input });

      const result = await pool.query(
        `SELECT status
         FROM payment_transaction
         WHERE idempotency_key = $1`,
        [`${input.bookingId}:SERVICE_REFUND:${input.sequence}`],
      );

      assert.equal(result.rows[0]?.status, 'PENDING');

      if (decline) {
        return {
          status: 'FAILED',
          failureCode: 'refund_failed',
        };
      }

      return {
        status: 'SUCCEEDED',
        refundRef: `rf_${randomUUID().slice(0, 12)}`,
      };
    },
  };
}

async function createCharge(id, type, amount, reference) {
  const result = await pool.query(
    `INSERT INTO payment_transaction
       (booking_id, type, status, amount_pence,
        idempotency_key, gateway_tx_ref, completed_at)
     VALUES ($1, $2, 'SUCCEEDED', $3, $4, $5, now())
     RETURNING id`,
    [id, type, amount, `${id}:${type}`, reference],
  );

  const transactionId = result.rows[0].id;

  await pool.query(
    `INSERT INTO invoice
       (invoice_number, document_type, transaction_id,
        booking_id, customer_name_snapshot,
        billing_address_snapshot, registration_snapshot,
        service_name_snapshot, amount_pence)
     VALUES ($1, 'INVOICE', $2, $3,
       'Synthetic Customer', '1 Test Street',
       'T67 PAY', 'Full service', $4)`,
    [`T-${randomUUID()}`, transactionId, id, amount],
  );

  return transactionId;
}

async function createBooking({ status = 'COMPLETED', balanceStatus = 'SETTLED' } = {}) {
  const id = randomUUID();

  await pool.query(
    `INSERT INTO booking
       (id, created_by, service_type_id,
        service_name_snapshot, duration_minutes_snapshot,
        price_pence_snapshot, deposit_pence, balance_pence,
        admin_note, day, start_at, end_at, bay_number,
        technician_id, status, balance_status)
     VALUES ($1, $2, $3, 'Full service', 60, 6000,
       600, 5400, 'Synthetic booking', '2026-01-05',
       '2026-01-05T09:00:00Z', '2026-01-05T10:00:00Z',
       1, $2, $4, $5)`,
    [id, admin.id, randomUUID(), status, balanceStatus],
  );

  const depositRef = `ch_dep_${id.slice(0, 8)}`;
  const balanceRef = `ch_bal_${id.slice(0, 8)}`;

  const depositId = await createCharge(id, 'DEPOSIT', 600, depositRef);

  const balanceId =
    balanceStatus === 'SETTLED' ? await createCharge(id, 'BALANCE', 5400, balanceRef) : null;

  return {
    id,
    depositRef,
    balanceRef,
    depositId,
    balanceId,
  };
}

async function executeRefund(
  id,
  {
    percent = 50,
    expected = 6000,
    reason = 'Customer service adjustment',
    actor = admin,
    requestId = randomUUID(),
    gateway = createGateway(),
    extra = {},
  } = {},
) {
  return recordGoodwillRefund(
    id,
    {
      refundPercent: String(percent),
      reason,
      expectedRefundablePence: String(expected),
      ...extra,
    },
    actor,
    {
      requestId,
      deps: { gateway },
    },
  );
}

async function readRefunds(id) {
  const result = await pool.query(
    `SELECT *
     FROM payment_transaction
     WHERE booking_id = $1
       AND type = 'SERVICE_REFUND'
     ORDER BY idempotency_key`,
    [id],
  );

  return result.rows;
}

async function readCharges(id) {
  const result = await pool.query(
    `SELECT *
     FROM payment_transaction
     WHERE booking_id = $1
       AND type IN ('DEPOSIT', 'BALANCE', 'MANUAL_SETTLEMENT')
     ORDER BY id`,
    [id],
  );

  return result.rows;
}

async function readDocuments(id, type) {
  const result = await pool.query(
    `SELECT *
     FROM invoice
     WHERE booking_id = $1
       AND document_type = $2
     ORDER BY invoice_number`,
    [id, type],
  );

  return result.rows;
}

async function readBooking(id) {
  const result = await pool.query('SELECT * FROM booking WHERE id = $1', [id]);

  return result.rows[0];
}

async function readStartedEvents() {
  const result = await pool.query(
    `SELECT *
     FROM audit_event
     WHERE action = 'TRANSACTION_STARTED'`,
  );

  return result.rows;
}

describe('T-67.4 successful PostgreSQL goodwill refunds', () => {
  test('executes a partial goodwill refund through T-64', async () => {
    const booking = await createBooking();

    const result = await executeRefund(booking.id);

    assert.equal(result.outcome, 'REFUNDED');
    assert.equal(result.amountPence, 3000);
  });

  test('executes a full goodwill refund', async () => {
    const booking = await createBooking();

    const result = await executeRefund(booking.id, {
      percent: 100,
    });

    assert.equal(result.outcome, 'REFUNDED');
    assert.equal(result.amountPence, 6000);

    const account = await getGoodwillFinancials(booking.id, admin);

    assert.equal(account.refundablePence, 0);
    assert.equal(account.refundedPence, 6000);
  });

  test('executes the minimum one percent refund', async () => {
    const booking = await createBooking();

    const result = await executeRefund(booking.id, {
      percent: 1,
    });

    assert.equal(result.amountPence, 60);
  });

  test('reduces the authoritative remaining refundable amount', async () => {
    const booking = await createBooking();

    await executeRefund(booking.id, {
      percent: 25,
    });

    const account = await getGoodwillFinancials(booking.id, admin);

    assert.deepEqual(account, {
      collectedPence: 6000,
      refundedPence: 1500,
      refundPendingPence: 0,
      refundablePence: 4500,
    });
  });

  test('preserves the original booking status', async () => {
    const booking = await createBooking();

    const before = await readBooking(booking.id);

    await executeRefund(booking.id);

    const after = await readBooking(booking.id);

    assert.equal(after.status, before.status);
    assert.equal(after.balance_status, before.balance_status);
  });

  test('preserves the original charge transactions', async () => {
    const booking = await createBooking();

    const original = await readCharges(booking.id);

    await executeRefund(booking.id);

    assert.deepEqual(await readCharges(booking.id), original);
  });

  test('records a successful service refund transaction', async () => {
    const booking = await createBooking();

    await executeRefund(booking.id);

    const refunds = await readRefunds(booking.id);

    assert.equal(refunds.length, 1);
    assert.equal(refunds[0].status, 'SUCCEEDED');
    assert.equal(refunds[0].amount_pence, 3000);
  });

  test('stores the normalised administrator reason', async () => {
    const booking = await createBooking();

    await executeRefund(booking.id, {
      reason: '  Customer service adjustment  ',
    });

    const [refund] = await readRefunds(booking.id);

    assert.equal(refund.reason, 'Customer service adjustment');
  });
});

describe('T-67.4 refund allocation and original payment protection', () => {
  test('refunds the balance charge before the deposit', async () => {
    const booking = await createBooking();
    const gateway = createGateway();

    await executeRefund(booking.id, { gateway });

    assert.equal(gateway.calls.length, 1);
    assert.equal(gateway.calls[0].chargeRef, booking.balanceRef);

    assert.equal(gateway.calls[0].amountPence, 3000);
  });

  test('splits a 95 percent refund across original charges', async () => {
    const booking = await createBooking();
    const gateway = createGateway();

    const result = await executeRefund(booking.id, {
      percent: 95,
      gateway,
    });

    assert.equal(result.amountPence, 5700);
    assert.equal(gateway.calls.length, 2);

    assert.deepEqual(
      gateway.calls.map((call) => [call.chargeRef, call.amountPence]),
      [
        [booking.balanceRef, 5400],
        [booking.depositRef, 300],
      ],
    );
  });

  test('associates refunds with the correct original transactions', async () => {
    const booking = await createBooking();

    await executeRefund(booking.id, {
      percent: 100,
    });

    const refunds = await readRefunds(booking.id);

    assert.equal(refunds.length, 2);
    assert.equal(refunds[0].refunds_transaction_id, booking.balanceId);

    assert.equal(refunds[1].refunds_transaction_id, booking.depositId);
  });

  test('ignores forged payment destination and amount fields', async () => {
    const booking = await createBooking();
    const gateway = createGateway();

    const result = await executeRefund(booking.id, {
      gateway,
      extra: {
        refundAmountPence: 1,
        amountPence: 999999,
        gatewayReference: 'FORGED',
        paymentToken: 'FORGED',
        refundDestination: 'FORGED',
      },
    });

    assert.equal(result.amountPence, 3000);

    assert.equal(gateway.calls[0].chargeRef, booking.balanceRef);
  });

  test('BR-27: excludes externally settled balances from gateway refunds', async () => {
    const booking = await createBooking({
      balanceStatus: 'OUTSTANDING',
    });

    await payments.settleManually(booking.id, { externalReference: 'COUNTER-106' }, admin);

    const account = await getGoodwillFinancials(booking.id, admin);

    assert.equal(account.collectedPence, 600);
    assert.equal(account.refundablePence, 600);

    const gateway = createGateway();

    const result = await executeRefund(booking.id, {
      percent: 100,
      expected: 600,
      gateway,
    });

    assert.equal(result.amountPence, 600);
    assert.equal(gateway.calls.length, 1);

    assert.equal(gateway.calls[0].chargeRef, booking.depositRef);
  });
});

describe('T-67.4 credit note and audit integration', () => {
  test('generates a credit note for a successful refund', async () => {
    const booking = await createBooking();

    const result = await executeRefund(booking.id);

    const notes = await readDocuments(booking.id, 'CREDIT_NOTE');

    assert.equal(notes.length, 1);
    assert.equal(notes[0].amount_pence, 3000);

    assert.equal(notes[0].invoice_number, result.refunds[0].creditNoteNumber);
  });

  test('generates separate credit notes for split refunds', async () => {
    const booking = await createBooking();

    await executeRefund(booking.id, {
      percent: 100,
    });

    const notes = await readDocuments(booking.id, 'CREDIT_NOTE');

    assert.equal(notes.length, 2);

    assert.equal(
      notes.reduce((total, note) => total + note.amount_pence, 0),
      6000,
    );
  });

  test('preserves the original financial invoices', async () => {
    const booking = await createBooking();

    const original = await readDocuments(booking.id, 'INVOICE');

    await executeRefund(booking.id);

    assert.deepEqual(await readDocuments(booking.id, 'INVOICE'), original);
  });

  test('attributes the refund to the authenticated administrator', async () => {
    const booking = await createBooking();

    await executeRefund(booking.id, {
      actor: secondAdmin,
      extra: {
        processedBy: admin.id,
        administratorId: admin.id,
      },
    });

    const [refund] = await readRefunds(booking.id);

    assert.equal(refund.processed_by, secondAdmin.id);
  });

  test('BR-44: records the administrator refund audit event', async () => {
    const booking = await createBooking();

    await executeRefund(booking.id);

    const events = await readStartedEvents();

    assert.equal(events.length, 1);
    assert.equal(events[0].actor_user_id, admin.id);

    assert.equal(events[0].reason, 'Customer service adjustment');
  });

  test('propagates the trusted request correlation identifier', async () => {
    const booking = await createBooking();

    const requestId = randomUUID();

    await executeRefund(booking.id, {
      requestId,
      extra: {
        requestId: randomUUID(),
      },
    });

    const [event] = await readStartedEvents();

    assert.equal(event.request_id, requestId);
  });
});

describe('T-67.4 rejected and pending refund integrity', () => {
  test('rejects an outdated refundable balance', async () => {
    const booking = await createBooking();
    const gateway = createGateway();

    await assert.rejects(
      executeRefund(booking.id, {
        expected: 5999,
        gateway,
      }),
      ConflictError,
    );

    assert.equal(gateway.calls.length, 0);
    assert.equal((await readRefunds(booking.id)).length, 0);
  });

  test('BR-17: duplicate submission refunds only once', async () => {
    const booking = await createBooking();
    const gateway = createGateway();

    await executeRefund(booking.id, { gateway });

    await assert.rejects(executeRefund(booking.id, { gateway }), ConflictError);

    assert.equal(gateway.calls.length, 1);
    assert.equal((await readRefunds(booking.id)).length, 1);
  });

  test('rejects a refund exceeding the remaining balance', async () => {
    const booking = await createBooking();
    const gateway = createGateway();

    await executeRefund(booking.id, {
      percent: 75,
      gateway,
    });

    await assert.rejects(
      executeRefund(booking.id, {
        percent: 50,
        expected: 1500,
        gateway,
      }),
      ValidationError,
    );

    assert.equal(gateway.calls.length, 1);
  });

  test('rejects a technician without financial changes', async () => {
    const booking = await createBooking();
    const gateway = createGateway();

    await assert.rejects(
      executeRefund(booking.id, {
        actor: {
          id: randomUUID(),
          role: 'TECHNICIAN',
        },
        gateway,
      }),
      ForbiddenError,
    );

    assert.equal(gateway.calls.length, 0);
    assert.equal((await readRefunds(booking.id)).length, 0);
    assert.equal((await readStartedEvents()).length, 0);
  });

  test('declined gateway refunds return a pending outcome', async () => {
    const booking = await createBooking();

    const gateway = createGateway({
      decline: true,
    });

    const result = await executeRefund(booking.id, {
      gateway,
    });

    assert.equal(result.outcome, 'PENDING');
    assert.equal(gateway.calls.length, 1);
    assert.equal(result.refunds[0].outcome, 'FAILED');
  });

  test('pending refund obligations reduce available funds', async () => {
    const booking = await createBooking();

    const gateway = createGateway({
      decline: true,
    });

    await executeRefund(booking.id, { gateway });

    const account = await getGoodwillFinancials(booking.id, admin);

    assert.equal(account.refundPendingPence, 3000);
    assert.equal(account.refundablePence, 3000);
    assert.equal(account.refundedPence, 0);
  });

  test('declined refunds do not generate successful credit notes', async () => {
    const booking = await createBooking();

    await executeRefund(booking.id, {
      gateway: createGateway({ decline: true }),
    });

    const notes = await readDocuments(booking.id, 'CREDIT_NOTE');

    assert.equal(notes.length, 0);
  });

  test('does not resend a declined refund on stale resubmission', async () => {
    const booking = await createBooking();

    const gateway = createGateway({
      decline: true,
    });

    await executeRefund(booking.id, { gateway });

    await assert.rejects(executeRefund(booking.id, { gateway }), ConflictError);

    assert.equal(gateway.calls.length, 1);
  });
});

async function competingRefunds() {
  const booking = await createBooking();

  const gateway = createGateway();

  const actors = [admin, secondAdmin];

  const requestIds = [randomUUID(), randomUUID()];

  const results = await Promise.allSettled(
    actors.map((actor, index) =>
      executeRefund(booking.id, {
        percent: 60,
        expected: 6000,
        actor,
        gateway,
        requestId: requestIds[index],
        reason: `Administrator ${index + 1} adjustment`,
      }),
    ),
  );

  const successful = results.filter((result) => result.status === 'fulfilled');

  const rejected = results.filter((result) => result.status === 'rejected');

  assert.equal(successful.length, 1);
  assert.equal(rejected.length, 1);
  assert.ok(rejected[0].reason instanceof ConflictError);

  const winnerIndex = results.findIndex((result) => result.status === 'fulfilled');

  return {
    booking,
    gateway,
    actors,
    requestIds,
    winnerIndex,
    result: successful[0].value,
  };
}

describe('T-67.4 concurrent administrator refunds', () => {
  test('EC-15: competing administrators produce one successful refund', async () => {
    const { result } = await competingRefunds();

    assert.equal(result.outcome, 'REFUNDED');
    assert.equal(result.amountPence, 3600);
  });

  test('competing refund requests contact the gateway only once', async () => {
    const { gateway, booking } = await competingRefunds();

    assert.equal(gateway.calls.length, 1);
    assert.equal(gateway.calls[0].amountPence, 3600);
    assert.equal(gateway.calls[0].chargeRef, booking.balanceRef);
  });

  test('concurrent refund requests preserve the financial cap', async () => {
    const { booking } = await competingRefunds();

    const account = await getGoodwillFinancials(booking.id, admin);

    assert.deepEqual(account, {
      collectedPence: 6000,
      refundedPence: 3600,
      refundPendingPence: 0,
      refundablePence: 2400,
    });
  });

  test('concurrent requests create one refund transaction', async () => {
    const { booking } = await competingRefunds();

    const refunds = await readRefunds(booking.id);

    assert.equal(refunds.length, 1);
    assert.equal(refunds[0].status, 'SUCCEEDED');
    assert.equal(refunds[0].amount_pence, 3600);
  });

  test('attributes the refund to the winning administrator', async () => {
    const { booking, actors, winnerIndex } = await competingRefunds();

    const [refund] = await readRefunds(booking.id);

    assert.equal(refund.processed_by, actors[winnerIndex].id);

    assert.equal(refund.reason, `Administrator ${winnerIndex + 1} adjustment`);
  });

  test('concurrent requests generate a single credit note', async () => {
    const { booking } = await competingRefunds();

    const notes = await readDocuments(booking.id, 'CREDIT_NOTE');

    assert.equal(notes.length, 1);
    assert.equal(notes[0].amount_pence, 3600);
  });

  test('concurrent requests preserve winning audit attribution', async () => {
    const { actors, requestIds, winnerIndex } = await competingRefunds();

    const events = await readStartedEvents();

    assert.equal(events.length, 1);

    assert.equal(events[0].actor_user_id, actors[winnerIndex].id);

    assert.equal(events[0].request_id, requestIds[winnerIndex]);
  });
});

function createTimeoutGateway() {
  const calls = [];

  return {
    calls,

    async refund(input) {
      calls.push({ ...input });

      const error = new Error('Synthetic gateway timeout');

      error.code = 'ETIMEDOUT';

      throw error;
    },
  };
}

describe('T-67.4 unknown gateway outcome protection', () => {
  test('reports an unknown gateway outcome as pending', async () => {
    const booking = await createBooking();

    const gateway = createTimeoutGateway();

    const result = await executeRefund(booking.id, {
      gateway,
    });

    assert.equal(result.outcome, 'PENDING');
    assert.equal(result.refunds[0].outcome, 'UNKNOWN');
    assert.equal(gateway.calls.length, 1);
  });

  test('retains a pending database transaction after gateway timeout', async () => {
    const booking = await createBooking();

    await executeRefund(booking.id, {
      gateway: createTimeoutGateway(),
    });

    const refunds = await readRefunds(booking.id);

    assert.equal(refunds.length, 1);
    assert.equal(refunds[0].status, 'PENDING');
    assert.equal(refunds[0].amount_pence, 3000);
  });

  test('unknown refunds remain reserved against available funds', async () => {
    const booking = await createBooking();

    await executeRefund(booking.id, {
      gateway: createTimeoutGateway(),
    });

    const account = await getGoodwillFinancials(booking.id, admin);

    assert.deepEqual(account, {
      collectedPence: 6000,
      refundedPence: 0,
      refundPendingPence: 3000,
      refundablePence: 3000,
    });
  });

  test('unknown refunds do not generate premature credit notes', async () => {
    const booking = await createBooking();

    const result = await executeRefund(booking.id, {
      gateway: createTimeoutGateway(),
    });

    assert.equal(result.refunds[0].creditNoteNumber, null);

    assert.equal((await readDocuments(booking.id, 'CREDIT_NOTE')).length, 0);
  });

  test('BR-17: stale resubmission does not resend an unknown refund', async () => {
    const booking = await createBooking();

    const gateway = createTimeoutGateway();

    await executeRefund(booking.id, { gateway });

    await assert.rejects(executeRefund(booking.id, { gateway }), ConflictError);

    assert.equal(gateway.calls.length, 1);
    assert.equal((await readRefunds(booking.id)).length, 1);
  });

  test('reading the financial account never resends pending refunds', async () => {
    const booking = await createBooking();

    const gateway = createTimeoutGateway();

    await executeRefund(booking.id, { gateway });

    await getGoodwillFinancials(booking.id, admin);
    await getGoodwillFinancials(booking.id, admin);
    await getGoodwillFinancials(booking.id, admin);

    assert.equal(gateway.calls.length, 1);

    const [refund] = await readRefunds(booking.id);

    assert.equal(refund.status, 'PENDING');
  });

  test('unknown refunds preserve original payment transactions', async () => {
    const booking = await createBooking();

    const original = await readCharges(booking.id);

    await executeRefund(booking.id, {
      gateway: createTimeoutGateway(),
    });

    assert.deepEqual(await readCharges(booking.id), original);
  });

  test('unknown refunds preserve existing invoices', async () => {
    const booking = await createBooking();

    const original = await readDocuments(booking.id, 'INVOICE');

    await executeRefund(booking.id, {
      gateway: createTimeoutGateway(),
    });

    assert.deepEqual(await readDocuments(booking.id, 'INVOICE'), original);
  });

  test('a subsequent valid refund uses a distinct idempotency key', async () => {
    const booking = await createBooking();

    const timeoutGateway = createTimeoutGateway();

    await executeRefund(booking.id, {
      gateway: timeoutGateway,
    });

    const successGateway = createGateway();

    await executeRefund(booking.id, {
      gateway: successGateway,
      percent: 10,
      expected: 3000,
    });

    const refunds = await readRefunds(booking.id);

    assert.equal(refunds.length, 2);

    assert.notEqual(refunds[0].idempotency_key, refunds[1].idempotency_key);

    assert.equal(refunds[0].status, 'PENDING');
    assert.equal(refunds[1].status, 'SUCCEEDED');

    assert.equal(timeoutGateway.calls.length, 1);
    assert.equal(successGateway.calls.length, 1);
  });
});

async function partiallySuccessfulRefund() {
  const booking = await createBooking();

  const calls = [];

  const gateway = {
    async refund(input) {
      calls.push({ ...input });

      if (input.chargeRef === booking.balanceRef) {
        return {
          status: 'FAILED',
          failureCode: 'refund_failed',
        };
      }

      return {
        status: 'SUCCEEDED',
        refundRef: `rf_${randomUUID().slice(0, 12)}`,
      };
    },
  };

  const result = await executeRefund(booking.id, {
    percent: 100,
    gateway,
  });

  return {
    booking,
    result,
    calls,
  };
}

describe('T-67.4 partially successful split refunds', () => {
  test('reports pending when only one refund component succeeds', async () => {
    const { result, calls } = await partiallySuccessfulRefund();

    assert.equal(result.outcome, 'PENDING');
    assert.equal(calls.length, 2);

    assert.deepEqual(
      result.refunds.map((refund) => refund.outcome),
      ['FAILED', 'SUCCEEDED'],
    );
  });

  test('preserves the financial allocation of partially successful refunds', async () => {
    const { booking } = await partiallySuccessfulRefund();

    const account = await getGoodwillFinancials(booking.id, admin);

    assert.deepEqual(account, {
      collectedPence: 6000,
      refundedPence: 600,
      refundPendingPence: 5400,
      refundablePence: 0,
    });
  });

  test('creates a credit note only for the successful component', async () => {
    const { booking, result } = await partiallySuccessfulRefund();

    const notes = await readDocuments(booking.id, 'CREDIT_NOTE');

    assert.equal(notes.length, 1);
    assert.equal(notes[0].amount_pence, 600);

    assert.equal(result.refunds[0].creditNoteNumber, null);

    assert.equal(notes[0].invoice_number, result.refunds[1].creditNoteNumber);
  });

  test('BR-28: exposes the failed component through the payment queue', async () => {
    await partiallySuccessfulRefund();

    const queue = await payments.listFailedRefunds(admin);

    assert.equal(queue.length, 1);
    assert.equal(queue[0].type, 'SERVICE_REFUND');
    assert.equal(queue[0].amountPence, 5400);
  });

  test('prevents additional refunds while all funds are allocated', async () => {
    const { booking } = await partiallySuccessfulRefund();

    const gateway = createGateway();

    await assert.rejects(
      executeRefund(booking.id, {
        percent: 1,
        expected: 0,
        gateway,
      }),
      ValidationError,
    );

    assert.equal(gateway.calls.length, 0);
    assert.equal((await readRefunds(booking.id)).length, 2);
  });
});
