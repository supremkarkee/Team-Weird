/**
 * T-59.3 / #97
 * Administrator cancellation PostgreSQL integration.
 *
 * US-BK-13, BR-26, BR-28, BR-44, W-33.
 *
 * Uses an isolated PostgreSQL test schema.
 */

import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { after, before, describe, test } from 'node:test';

import { createOwnSchema } from '../../bookings/tests/helpers/own-schema.js';

const tables = [
  'garage_config',
  'bay',
  'calendar_day',
  'technician_unavailability',
  'app_user',
  'staff_profile',
  'customer_profile',
  'vehicle',
  'booking',
  'payment_transaction',
  'invoice',
  'audit_event',
];

const own = await createOwnSchema('t59_cancellation', tables, {
  sequences: ['invoice_number_seq', 'credit_note_number_seq'],
});

const { pool } = await import('../../../shared/db.js');

const { cancelBookingAsAdmin } = await import('../cancellation-action.js');

const { ConflictError } = await import('../../../shared/errors.js');

const admin = {
  id: randomUUID(),
  role: 'GARAGE_ADMIN',
};

const technicianId = randomUUID();
const customerId = randomUUID();
const vehicleId = randomUUID();
const serviceId = randomUUID();

let appointmentOffset = 0;

before(async () => {
  const result = await pool.query(`
    SELECT
      current_database() AS database_name,
      current_setting('search_path') AS schema_name
  `);

  assert.equal(result.rows[0].database_name, 'garage_test');

  assert.equal(result.rows[0].schema_name, own.schema);

  await pool.query(`
    INSERT INTO garage_config (
      time_zone,
      operating_days,
      opening_time,
      closing_time,
      horizon_days,
      deposit_percent,
      self_cancel_minutes,
      max_active_bookings,
      max_checkout_holds,
      no_show_grace_minutes
    )
    VALUES (
      'Europe/London',
      'MON-FRI',
      '09:00',
      '17:00',
      60,
      10,
      120,
      2,
      1,
      30
    )
  `);

  await pool.query(`
    INSERT INTO bay (bay_number)
    VALUES (1), (2), (3)
  `);

  await pool.query(
    `
      INSERT INTO app_user (
        id,
        email,
        role,
        status
      )
      VALUES
        ($1, 't59-admin@test.invalid', 'GARAGE_ADMIN', 'ACTIVE'),
        ($2, 't59-tech@test.invalid', 'TECHNICIAN', 'ACTIVE')
    `,
    [admin.id, technicianId],
  );

  await pool.query(
    `
      INSERT INTO staff_profile (
        user_id,
        full_name
      )
      VALUES ($1, 'Daniel Harris')
    `,
    [technicianId],
  );

  await pool.query(
    `
      INSERT INTO app_user (
        id,
        email,
        role,
        status,
        email_verified_at
      )
      VALUES (
        $1,
        't59-customer@test.invalid',
        'CUSTOMER',
        'ACTIVE',
        now()
      )
    `,
    [customerId],
  );

  await pool.query(
    `
      INSERT INTO customer_profile (
        user_id,
        full_name,
        phone_number
      )
      VALUES (
        $1,
        'Emily Carter',
        '+447700900059'
      )
    `,
    [customerId],
  );

  await pool.query(
    `
      INSERT INTO vehicle (
        id,
        owner_id,
        registration_number,
        make,
        model,
        manufacture_year,
        fuel_type
      )
      VALUES (
        $1,
        $2,
        'AB12 CDE',
        'Ford',
        'Focus',
        2020,
        'PETROL'
      )
    `,
    [vehicleId, customerId],
  );

  await pool.query(
    `
      INSERT INTO service_type (
        id,
        name,
        duration_minutes,
        price_pence,
        is_active
      )
      VALUES (
        $1,
        'Basic Service',
        60,
        6000,
        true
      )
    `,
    [serviceId],
  );
});

after(async () => {
  await pool.end();
  await own.drop();
});

/**
 * Create an independent booking with a paid £6 deposit.
 */
async function createPaidBooking(status = 'CONFIRMED') {
  appointmentOffset += 1;

  const result = await pool.query(
    `
      INSERT INTO booking (
        customer_id,
        vehicle_id,
        created_by,
        service_type_id,
        service_name_snapshot,
        duration_minutes_snapshot,
        price_pence_snapshot,
        deposit_pence,
        balance_pence,
        registration_snapshot,
        day,
        start_at,
        end_at,
        bay_number,
        technician_id,
        status,
        balance_status,
        confirmed_at
      )
      SELECT
        $1,
        $2,
        $1,
        $3,
        'Basic Service',
        60,
        6000,
        600,
        5400,
        'AB12 CDE',
        (appointment AT TIME ZONE 'Europe/London')::date,
        appointment,
        appointment + interval '60 minutes',
        1,
        $4,
        $5,
        'DEPOSIT_PAID',
        now()
      FROM (
        SELECT (
          (
            (now() AT TIME ZONE 'Europe/London')::date
            + $6::integer
          ) + time '10:00'
        ) AT TIME ZONE 'Europe/London' AS appointment
      ) AS slot
      RETURNING id
    `,
    [customerId, vehicleId, serviceId, technicianId, status, appointmentOffset],
  );

  const id = result.rows[0].id;

  await pool.query(
    `
      INSERT INTO payment_transaction (
        booking_id,
        type,
        status,
        amount_pence,
        idempotency_key,
        gateway_tx_ref,
        completed_at
      )
      VALUES (
        $1,
        'DEPOSIT',
        'SUCCEEDED',
        600,
        $2,
        $3,
        now()
      )
    `,
    [id, `${id}:DEPOSIT`, `ch_${id.slice(0, 8)}`],
  );

  return id;
}

async function readBooking(id) {
  const result = await pool.query(
    `
      SELECT *
      FROM booking
      WHERE id = $1
    `,
    [id],
  );

  return result.rows[0];
}

async function readPayments(id) {
  const result = await pool.query(
    `
      SELECT
        type,
        status,
        amount_pence
      FROM payment_transaction
      WHERE booking_id = $1
      ORDER BY type
    `,
    [id],
  );

  return result.rows;
}

async function readCancellationAudit(id) {
  const result = await pool.query(
    `
      SELECT
        action,
        from_state,
        to_state,
        reason,
        actor_user_id,
        actor_role_snapshot
      FROM audit_event
      WHERE entity_id = $1
        AND action = 'BOOKING_CANCELLED_BY_ADMIN'
      ORDER BY occurred_at
    `,
    [id],
  );

  return result.rows;
}

async function cancelWithoutRefund(id) {
  await cancelBookingAsAdmin(
    id,
    {
      reason: '  Unexpected garage closure  ',
      refundPercent: '0',
    },
    admin,
  );
}

describe('T-59.3 zero-refund cancellation integration', () => {
  test('cancels a confirmed booking', async () => {
    const id = await createPaidBooking();

    await cancelWithoutRefund(id);

    const booking = await readBooking(id);

    assert.equal(booking.status, 'CANCELLED_ADMIN');
  });

  test('cancels a reassignment-required booking', async () => {
    const id = await createPaidBooking('REASSIGNMENT_REQUIRED');

    await cancelWithoutRefund(id);

    const booking = await readBooking(id);

    assert.equal(booking.status, 'CANCELLED_ADMIN');
  });

  test('records a zero refund percentage', async () => {
    const id = await createPaidBooking();

    await cancelWithoutRefund(id);

    const booking = await readBooking(id);

    assert.equal(booking.cancellation_refund_percent, 0);
  });

  test('stores the trimmed administrator reason', async () => {
    const id = await createPaidBooking();

    await cancelWithoutRefund(id);

    const booking = await readBooking(id);

    assert.equal(booking.cancellation_reason, 'Unexpected garage closure');
  });

  test('records the authenticated administrator', async () => {
    const id = await createPaidBooking();

    await cancelWithoutRefund(id);

    const booking = await readBooking(id);

    assert.equal(booking.cancelled_by, admin.id);
  });

  test('records the cancellation timestamp', async () => {
    const id = await createPaidBooking();

    await cancelWithoutRefund(id);

    const booking = await readBooking(id);

    assert.ok(booking.cancelled_at);
  });

  test('preserves the original deposit amount', async () => {
    const id = await createPaidBooking();

    const original = await readBooking(id);

    await cancelWithoutRefund(id);

    const updated = await readBooking(id);

    assert.equal(updated.deposit_pence, original.deposit_pence);
  });

  test('preserves the original service price', async () => {
    const id = await createPaidBooking();

    const original = await readBooking(id);

    await cancelWithoutRefund(id);

    const updated = await readBooking(id);

    assert.equal(updated.price_pence_snapshot, original.price_pence_snapshot);
  });

  test('retains the successful deposit transaction', async () => {
    const id = await createPaidBooking();

    await cancelWithoutRefund(id);

    const payments = await readPayments(id);

    assert.equal(payments.length, 1);
    assert.equal(payments[0].type, 'DEPOSIT');
    assert.equal(payments[0].status, 'SUCCEEDED');
    assert.equal(Number(payments[0].amount_pence), 600);
  });

  test('creates no deposit refund transaction', async () => {
    const id = await createPaidBooking();

    await cancelWithoutRefund(id);

    const result = await pool.query(
      `
        SELECT id
        FROM payment_transaction
        WHERE booking_id = $1
          AND type = 'DEPOSIT_REFUND'
      `,
      [id],
    );

    assert.equal(result.rowCount, 0);
  });

  test('creates no credit note', async () => {
    const id = await createPaidBooking();

    await cancelWithoutRefund(id);

    const result = await pool.query(
      `
        SELECT invoice_number
        FROM invoice
        WHERE booking_id = $1
          AND document_type = 'CREDIT_NOTE'
      `,
      [id],
    );

    assert.equal(result.rowCount, 0);
  });

  test('creates exactly one cancellation audit event', async () => {
    const id = await createPaidBooking();

    await cancelWithoutRefund(id);

    const audit = await readCancellationAudit(id);

    assert.equal(audit.length, 1);
  });

  test('records the correct audit state transition', async () => {
    const id = await createPaidBooking();

    await cancelWithoutRefund(id);

    const [audit] = await readCancellationAudit(id);

    assert.equal(audit.from_state, 'CONFIRMED');
    assert.equal(audit.to_state, 'CANCELLED_ADMIN');
  });

  test('records administrator identity in the audit event', async () => {
    const id = await createPaidBooking();

    await cancelWithoutRefund(id);

    const [audit] = await readCancellationAudit(id);

    assert.equal(audit.actor_user_id, admin.id);

    assert.equal(audit.actor_role_snapshot, 'GARAGE_ADMIN');
  });

  test('records the cancellation reason in the audit event', async () => {
    const id = await createPaidBooking();

    await cancelWithoutRefund(id);

    const [audit] = await readCancellationAudit(id);

    assert.equal(audit.reason, 'Unexpected garage closure');
  });

  test('rejects a duplicate cancellation', async () => {
    const id = await createPaidBooking();

    await cancelWithoutRefund(id);

    await assert.rejects(cancelWithoutRefund(id), ConflictError);
  });

  test('duplicate cancellation creates no additional audit event', async () => {
    const id = await createPaidBooking();

    await cancelWithoutRefund(id);

    await assert.rejects(cancelWithoutRefund(id), ConflictError);

    const audit = await readCancellationAudit(id);

    assert.equal(audit.length, 1);
  });

  test('ignores forged financial and administrator fields', async () => {
    const id = await createPaidBooking();

    await cancelBookingAsAdmin(
      id,
      {
        reason: 'Garage closure',
        refundPercent: '0',
        depositPence: 999999,
        refundPence: 999999,
        administratorId: randomUUID(),
        cancelledBy: randomUUID(),
      },
      admin,
    );

    const booking = await readBooking(id);
    const payments = await readPayments(id);

    assert.equal(booking.cancelled_by, admin.id);
    assert.equal(Number(booking.deposit_pence), 600);
    assert.equal(booking.cancellation_refund_percent, 0);
    assert.equal(payments.length, 1);
  });
});

/**
 * T-59.3 partial-refund integration.
 *
 * Real PostgreSQL records with an isolated simulated gateway.
 */

const { createTokenCrypto } = await import('../../payments/crypto.js');

const { isInTransaction } = await import('../../../shared/transaction-context.js');

async function createInvoicedBooking(status = 'CONFIRMED') {
  const id = await createPaidBooking(status);

  const deposit = await pool.query(
    `
      SELECT id
      FROM payment_transaction
      WHERE booking_id = $1
        AND type = 'DEPOSIT'
        AND status = 'SUCCEEDED'
    `,
    [id],
  );

  assert.equal(deposit.rowCount, 1);

  await pool.query(
    `
      INSERT INTO invoice (
        invoice_number,
        document_type,
        transaction_id,
        booking_id,
        customer_name_snapshot,
        billing_address_snapshot,
        registration_snapshot,
        service_name_snapshot,
        amount_pence
      )
      VALUES (
        $1,
        'INVOICE',
        $2,
        $3,
        'Emily Carter',
        '12 Test Road',
        'AB12 CDE',
        'Basic Service',
        600
      )
    `,
    ['INV-' + id.slice(0, 8), deposit.rows[0].id, id],
  );

  return id;
}

function createRefundGateway() {
  const calls = [];

  return {
    calls,

    async refund(input) {
      calls.push({
        ...input,
        insideTransaction: isInTransaction(),
      });

      return {
        ...input,
        status: 'SUCCEEDED',
        refundRef: 'rf_' + input.bookingId.slice(0, 8),
      };
    },
  };
}

function createPaymentDependencies(gateway) {
  return {
    gateway,
    tokenCrypto: createTokenCrypto({
      tokenEncryptionKey: '59'.repeat(32),
    }),
  };
}

async function cancelWithRefund(id, refundPercent, gateway) {
  await cancelBookingAsAdmin(
    id,
    {
      reason: '  Workshop equipment failure  ',
      refundPercent,
    },
    admin,
    {
      paymentDeps: createPaymentDependencies(gateway),
    },
  );
}

async function readRefunds(id) {
  const result = await pool.query(
    `
      SELECT
        status,
        amount_pence,
        reason,
        processed_by
      FROM payment_transaction
      WHERE booking_id = $1
        AND type = 'DEPOSIT_REFUND'
    `,
    [id],
  );

  return result.rows;
}

async function readCreditNotes(id) {
  const result = await pool.query(
    `
      SELECT
        invoice_number,
        amount_pence,
        document_type
      FROM invoice
      WHERE booking_id = $1
        AND document_type = 'CREDIT_NOTE'
    `,
    [id],
  );

  return result.rows;
}

describe('T-59.3 partial-refund integration', () => {
  test('cancels a booking with a 50 percent refund', async () => {
    const id = await createInvoicedBooking();
    const gateway = createRefundGateway();

    await cancelWithRefund(id, '50', gateway);

    const booking = await readBooking(id);

    assert.equal(booking.status, 'CANCELLED_ADMIN');
    assert.equal(booking.cancellation_refund_percent, 50);
  });

  test('refunds 300 pence from a 600 pence deposit', async () => {
    const id = await createInvoicedBooking();
    const gateway = createRefundGateway();

    await cancelWithRefund(id, '50', gateway);

    const refunds = await readRefunds(id);

    assert.equal(refunds.length, 1);
    assert.equal(Number(refunds[0].amount_pence), 300);
  });

  test('calculates the refund from the deposit rather than the service price', async () => {
    const id = await createInvoicedBooking();
    const gateway = createRefundGateway();

    await cancelWithRefund(id, '50', gateway);

    const booking = await readBooking(id);
    const refunds = await readRefunds(id);

    assert.equal(Number(booking.price_pence_snapshot), 6000);
    assert.equal(Number(booking.deposit_pence), 600);
    assert.equal(Number(refunds[0].amount_pence), 300);
  });

  test('calls the simulated gateway exactly once', async () => {
    const id = await createInvoicedBooking();
    const gateway = createRefundGateway();

    await cancelWithRefund(id, '50', gateway);

    assert.equal(gateway.calls.length, 1);
    assert.equal(gateway.calls[0].amountPence, 300);
  });

  test('executes the refund outside the cancellation transaction', async () => {
    const id = await createInvoicedBooking();
    const gateway = createRefundGateway();

    await cancelWithRefund(id, '50', gateway);

    assert.equal(gateway.calls.length, 1);
    assert.equal(gateway.calls[0].insideTransaction, false);
  });

  test('records a successful refund transaction', async () => {
    const id = await createInvoicedBooking();
    const gateway = createRefundGateway();

    await cancelWithRefund(id, '50', gateway);

    const refunds = await readRefunds(id);

    assert.equal(refunds.length, 1);
    assert.equal(refunds[0].status, 'SUCCEEDED');
  });

  test('attributes the refund to the authenticated administrator', async () => {
    const id = await createInvoicedBooking();
    const gateway = createRefundGateway();

    await cancelWithRefund(id, '50', gateway);

    const [refund] = await readRefunds(id);

    assert.equal(refund.processed_by, admin.id);
  });

  test('records the trimmed refund reason', async () => {
    const id = await createInvoicedBooking();
    const gateway = createRefundGateway();

    await cancelWithRefund(id, '50', gateway);

    const [refund] = await readRefunds(id);

    assert.equal(refund.reason, 'Workshop equipment failure');
  });

  test('creates exactly one credit note', async () => {
    const id = await createInvoicedBooking();
    const gateway = createRefundGateway();

    await cancelWithRefund(id, '50', gateway);

    const notes = await readCreditNotes(id);

    assert.equal(notes.length, 1);
    assert.equal(notes[0].document_type, 'CREDIT_NOTE');
  });

  test('credit note matches the refunded amount', async () => {
    const id = await createInvoicedBooking();
    const gateway = createRefundGateway();

    await cancelWithRefund(id, '50', gateway);

    const [note] = await readCreditNotes(id);
    const [refund] = await readRefunds(id);

    assert.equal(Number(note.amount_pence), 300);

    assert.equal(Number(note.amount_pence), Number(refund.amount_pence));
  });

  test('preserves the original deposit transaction', async () => {
    const id = await createInvoicedBooking();
    const gateway = createRefundGateway();

    await cancelWithRefund(id, '50', gateway);

    const payments = await readPayments(id);

    const deposit = payments.find((payment) => payment.type === 'DEPOSIT');

    assert.ok(deposit);
    assert.equal(deposit.status, 'SUCCEEDED');
    assert.equal(Number(deposit.amount_pence), 600);
  });

  test('retains the unrefunded portion of the deposit', async () => {
    const id = await createInvoicedBooking();
    const gateway = createRefundGateway();

    await cancelWithRefund(id, '50', gateway);

    const booking = await readBooking(id);
    const [refund] = await readRefunds(id);

    const retained = Number(booking.deposit_pence) - Number(refund.amount_pence);

    assert.equal(retained, 300);
  });

  test('records one cancellation audit event', async () => {
    const id = await createInvoicedBooking();
    const gateway = createRefundGateway();

    await cancelWithRefund(id, '50', gateway);

    const audit = await readCancellationAudit(id);

    assert.equal(audit.length, 1);
    assert.equal(audit[0].actor_user_id, admin.id);
    assert.equal(audit[0].to_state, 'CANCELLED_ADMIN');
  });

  for (const [percentage, expectedPence] of [
    [1, 6],
    [10, 60],
    [25, 150],
    [33, 198],
    [75, 450],
    [90, 540],
    [99, 594],
  ]) {
    test('calculates a ' + percentage + ' percent refund correctly', async () => {
      const id = await createInvoicedBooking();
      const gateway = createRefundGateway();

      await cancelWithRefund(id, String(percentage), gateway);

      const refunds = await readRefunds(id);
      const notes = await readCreditNotes(id);

      assert.equal(refunds.length, 1);
      assert.equal(notes.length, 1);

      assert.equal(Number(refunds[0].amount_pence), expectedPence);

      assert.equal(Number(notes[0].amount_pence), expectedPence);

      assert.equal(gateway.calls.length, 1);

      assert.equal(gateway.calls[0].amountPence, expectedPence);
    });
  }
});

describe('T-59.3 full-refund integration', () => {
  test('cancels a booking with a full deposit refund', async () => {
    const id = await createInvoicedBooking();
    const gateway = createRefundGateway();

    await cancelWithRefund(id, '100', gateway);

    const booking = await readBooking(id);

    assert.equal(booking.status, 'CANCELLED_ADMIN');
    assert.equal(booking.cancellation_refund_percent, 100);
  });

  test('refunds the entire 600 pence deposit', async () => {
    const id = await createInvoicedBooking();
    const gateway = createRefundGateway();

    await cancelWithRefund(id, '100', gateway);

    const refunds = await readRefunds(id);

    assert.equal(refunds.length, 1);
    assert.equal(Number(refunds[0].amount_pence), 600);
    assert.equal(refunds[0].status, 'SUCCEEDED');
  });

  test('accepts full refunds for flagged bookings', async () => {
    const id = await createInvoicedBooking('REASSIGNMENT_REQUIRED');

    const gateway = createRefundGateway();

    await cancelWithRefund(id, '100', gateway);

    const booking = await readBooking(id);
    const refunds = await readRefunds(id);

    assert.equal(booking.status, 'CANCELLED_ADMIN');
    assert.equal(Number(refunds[0].amount_pence), 600);
  });

  test('full refund leaves no retained deposit', async () => {
    const id = await createInvoicedBooking();
    const gateway = createRefundGateway();

    await cancelWithRefund(id, '100', gateway);

    const booking = await readBooking(id);
    const [refund] = await readRefunds(id);

    const retained = Number(booking.deposit_pence) - Number(refund.amount_pence);

    assert.equal(retained, 0);
  });

  test('full refund produces one matching credit note', async () => {
    const id = await createInvoicedBooking();
    const gateway = createRefundGateway();

    await cancelWithRefund(id, '100', gateway);

    const notes = await readCreditNotes(id);

    assert.equal(notes.length, 1);
    assert.equal(Number(notes[0].amount_pence), 600);
    assert.match(notes[0].invoice_number, /^CN-\d{6}$/);
  });

  test('full refund preserves the original invoice', async () => {
    const id = await createInvoicedBooking();
    const gateway = createRefundGateway();

    await cancelWithRefund(id, '100', gateway);

    const result = await pool.query(
      `
        SELECT amount_pence
        FROM invoice
        WHERE booking_id = $1
          AND document_type = 'INVOICE'
      `,
      [id],
    );

    assert.equal(result.rowCount, 1);
    assert.equal(Number(result.rows[0].amount_pence), 600);
  });

  test('full refund does not exceed the paid deposit', async () => {
    const id = await createInvoicedBooking();
    const gateway = createRefundGateway();

    await cancelWithRefund(id, '100', gateway);

    const payments = await readPayments(id);

    const deposit = payments.find((payment) => payment.type === 'DEPOSIT');

    const refund = payments.find((payment) => payment.type === 'DEPOSIT_REFUND');

    assert.ok(deposit);
    assert.ok(refund);

    assert.equal(Number(refund.amount_pence), Number(deposit.amount_pence));
  });

  test('full refund invokes the gateway outside the transaction', async () => {
    const id = await createInvoicedBooking();
    const gateway = createRefundGateway();

    await cancelWithRefund(id, '100', gateway);

    assert.equal(gateway.calls.length, 1);
    assert.equal(gateway.calls[0].amountPence, 600);
    assert.equal(gateway.calls[0].insideTransaction, false);
  });

  test('duplicate full refund requests are rejected', async () => {
    const id = await createInvoicedBooking();
    const gateway = createRefundGateway();

    await cancelWithRefund(id, '100', gateway);

    await assert.rejects(cancelWithRefund(id, '100', gateway), ConflictError);

    assert.equal(gateway.calls.length, 1);

    const refunds = await readRefunds(id);
    const notes = await readCreditNotes(id);
    const audit = await readCancellationAudit(id);

    assert.equal(refunds.length, 1);
    assert.equal(notes.length, 1);
    assert.equal(audit.length, 1);
  });

  test('full refund ignores forged browser financial values', async () => {
    const id = await createInvoicedBooking();
    const gateway = createRefundGateway();

    await cancelBookingAsAdmin(
      id,
      {
        reason: 'Workshop closure',
        refundPercent: '100',
        depositPence: 999999,
        refundPence: 999999,
        pricePence: 999999,
        administratorId: randomUUID(),
        processedBy: randomUUID(),
      },
      admin,
      {
        paymentDeps: createPaymentDependencies(gateway),
      },
    );

    const [refund] = await readRefunds(id);

    assert.equal(Number(refund.amount_pence), 600);
    assert.equal(refund.processed_by, admin.id);
    assert.equal(gateway.calls[0].amountPence, 600);
  });
});

const { GatewayError } = await import('../../payments/gateway-client.js');

function createFailureGateway(mode) {
  const calls = [];

  return {
    calls,

    async refund(input) {
      calls.push({
        ...input,
        insideTransaction: isInTransaction(),
      });

      if (mode === 'timeout') {
        throw new GatewayError('GATEWAY_TIMEOUT');
      }

      return {
        status: 'FAILED',
        failureCode: 'refund_failed',
      };
    },
  };
}

describe('T-59.3 refund failure recovery', () => {
  for (const [mode, expectedStatus] of [
    ['declined', 'FAILED'],
    ['timeout', 'PENDING'],
  ]) {
    test(mode + ' refund leaves the booking cancelled', async () => {
      const id = await createInvoicedBooking();
      const gateway = createFailureGateway(mode);

      await cancelWithRefund(id, '50', gateway);

      const booking = await readBooking(id);

      assert.equal(booking.status, 'CANCELLED_ADMIN');
      assert.equal(booking.cancellation_refund_percent, 50);
      assert.ok(booking.cancelled_at);
    });

    test(mode + ' refund records the correct payment status', async () => {
      const id = await createInvoicedBooking();
      const gateway = createFailureGateway(mode);

      await cancelWithRefund(id, '50', gateway);

      const refunds = await readRefunds(id);

      assert.equal(refunds.length, 1);
      assert.equal(refunds[0].status, expectedStatus);
      assert.equal(Number(refunds[0].amount_pence), 300);
    });

    test(mode + ' refund creates no credit note', async () => {
      const id = await createInvoicedBooking();
      const gateway = createFailureGateway(mode);

      await cancelWithRefund(id, '50', gateway);

      const notes = await readCreditNotes(id);

      assert.equal(notes.length, 0);
    });

    test(mode + ' refund preserves the original deposit', async () => {
      const id = await createInvoicedBooking();
      const gateway = createFailureGateway(mode);

      await cancelWithRefund(id, '50', gateway);

      const payments = await readPayments(id);

      const deposit = payments.find((payment) => payment.type === 'DEPOSIT');

      assert.ok(deposit);
      assert.equal(deposit.status, 'SUCCEEDED');
      assert.equal(Number(deposit.amount_pence), 600);
    });

    test(mode + ' refund preserves administrator attribution', async () => {
      const id = await createInvoicedBooking();
      const gateway = createFailureGateway(mode);

      await cancelWithRefund(id, '50', gateway);

      const [refund] = await readRefunds(id);
      const booking = await readBooking(id);

      assert.equal(refund.processed_by, admin.id);
      assert.equal(booking.cancelled_by, admin.id);

      assert.equal(refund.reason, 'Workshop equipment failure');
    });

    test(mode + ' refund preserves cancellation audit history', async () => {
      const id = await createInvoicedBooking();
      const gateway = createFailureGateway(mode);

      await cancelWithRefund(id, '50', gateway);

      const audit = await readCancellationAudit(id);

      assert.equal(audit.length, 1);
      assert.equal(audit[0].from_state, 'CONFIRMED');
      assert.equal(audit[0].to_state, 'CANCELLED_ADMIN');
      assert.equal(audit[0].actor_user_id, admin.id);

      assert.equal(audit[0].reason, 'Workshop equipment failure');
    });

    test(mode + ' refund occurs outside the transaction', async () => {
      const id = await createInvoicedBooking();
      const gateway = createFailureGateway(mode);

      await cancelWithRefund(id, '50', gateway);

      assert.equal(gateway.calls.length, 1);
      assert.equal(gateway.calls[0].insideTransaction, false);
      assert.equal(gateway.calls[0].amountPence, 300);
    });

    test(mode + ' refund prevents duplicate cancellation attempts', async () => {
      const id = await createInvoicedBooking();
      const gateway = createFailureGateway(mode);

      await cancelWithRefund(id, '50', gateway);

      await assert.rejects(cancelWithRefund(id, '50', gateway), ConflictError);

      const refunds = await readRefunds(id);
      const audit = await readCancellationAudit(id);
      const notes = await readCreditNotes(id);

      assert.equal(gateway.calls.length, 1);
      assert.equal(refunds.length, 1);
      assert.equal(refunds[0].status, expectedStatus);
      assert.equal(audit.length, 1);
      assert.equal(notes.length, 0);
    });
  }
});

describe('T-59.3 concurrent cancellation integrity', () => {
  test('simultaneous cancellation requests produce one committed cancellation', async () => {
    const id = await createInvoicedBooking();
    const gateway = createRefundGateway();

    const results = await Promise.allSettled([
      cancelWithRefund(id, '50', gateway),
      cancelWithRefund(id, '100', gateway),
    ]);

    const successful = results.filter((result) => result.status === 'fulfilled');

    const rejected = results.filter((result) => result.status === 'rejected');

    assert.equal(successful.length, 1);
    assert.equal(rejected.length, 1);

    assert.ok(rejected[0].reason instanceof ConflictError);

    const booking = await readBooking(id);
    const refunds = await readRefunds(id);
    const notes = await readCreditNotes(id);
    const audit = await readCancellationAudit(id);

    assert.equal(booking.status, 'CANCELLED_ADMIN');

    assert.equal(gateway.calls.length, 1);
    assert.equal(refunds.length, 1);
    assert.equal(notes.length, 1);
    assert.equal(audit.length, 1);

    const expectedPercent = results[0].status === 'fulfilled' ? 50 : 100;

    const expectedAmount = expectedPercent === 50 ? 300 : 600;

    assert.equal(booking.cancellation_refund_percent, expectedPercent);

    assert.equal(Number(refunds[0].amount_pence), expectedAmount);

    assert.equal(Number(notes[0].amount_pence), expectedAmount);

    assert.equal(gateway.calls[0].amountPence, expectedAmount);

    assert.equal(refunds[0].status, 'SUCCEEDED');
  });

  test('rejects cancellation inside an existing transaction without changing financial records', async () => {
    const id = await createInvoicedBooking();
    const gateway = createRefundGateway();

    const { withTransaction } = await import('../../../shared/db.js');

    const original = await readBooking(id);
    const originalPayments = await readPayments(id);

    await assert.rejects(
      withTransaction(() => cancelWithRefund(id, '50', gateway)),
      /owns its transactions/,
    );

    const updated = await readBooking(id);
    const payments = await readPayments(id);
    const audit = await readCancellationAudit(id);
    const refunds = await readRefunds(id);
    const notes = await readCreditNotes(id);

    assert.equal(updated.status, 'CONFIRMED');

    assert.deepEqual(updated, original);
    assert.deepEqual(payments, originalPayments);

    assert.equal(audit.length, 0);
    assert.equal(refunds.length, 0);
    assert.equal(notes.length, 0);
    assert.equal(gateway.calls.length, 0);
  });

  test('cancellation is committed before the refund gateway is called', async () => {
    const id = await createInvoicedBooking();

    const observations = [];

    const gateway = {
      async refund(input) {
        const booking = await readBooking(id);
        const audit = await readCancellationAudit(id);
        const refunds = await readRefunds(id);

        observations.push({
          insideTransaction: isInTransaction(),
          bookingStatus: booking.status,
          auditCount: audit.length,
          refundCount: refunds.length,
          refundStatus: refunds[0]?.status,
        });

        return {
          ...input,
          status: 'SUCCEEDED',
          refundRef: 'rf_' + id.slice(0, 8),
        };
      },
    };

    await cancelWithRefund(id, '50', gateway);

    assert.equal(observations.length, 1);

    assert.deepEqual(observations[0], {
      insideTransaction: false,
      bookingStatus: 'CANCELLED_ADMIN',
      auditCount: 1,
      refundCount: 1,
      refundStatus: 'PENDING',
    });

    const refunds = await readRefunds(id);
    const notes = await readCreditNotes(id);

    assert.equal(refunds.length, 1);
    assert.equal(refunds[0].status, 'SUCCEEDED');
    assert.equal(notes.length, 1);
  });
});
