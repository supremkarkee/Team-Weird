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
