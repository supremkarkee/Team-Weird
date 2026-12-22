// T-94 part 2: the garage admin's booking actions (markNoShow, cancelAsAdmin, reassign,
// reschedule) through the public bookings interface, against real PostgreSQL in a
// schema of this file's own (helpers/own-schema.js), so the race tests can use several
// connections.
import assert from 'node:assert/strict';
import { after, before, beforeEach, describe, test } from 'node:test';

import { createOwnSchema } from './helpers/own-schema.js';

const TABLES = [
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
const own = await createOwnSchema('t94_admin', TABLES, {
  sequences: ['invoice_number_seq', 'credit_note_number_seq'],
});

const { pool } = await import('../../../shared/db.js');
const bookings = await import('../index.js');
const actions = await import('../admin-actions.js');
const { createTokenCrypto } = await import('../../payments/crypto.js');
const { GatewayError } = await import('../../payments/gateway-client.js');
const { ConflictError, ForbiddenError, NotFoundError, ValidationError } =
  await import('../../../shared/errors.js');

const T1 = '00000000-0000-4000-8000-0000000094e1';
const T2 = '00000000-0000-4000-8000-0000000094e2';
const C1 = '00000000-0000-4000-8000-0000000094d1';
const ADMIN = '00000000-0000-4000-8000-0000000094b1';
const SERVICE = '11111111-1111-4111-8111-1111111194b1';
const CAR = '33333333-3333-4333-8333-3333333394d1';
const CAR2 = '33333333-3333-4333-8333-3333333394d2';
const GARAGE_ADMIN = Object.freeze({ id: ADMIN, role: 'GARAGE_ADMIN' });
const NOT_ADMINS = [
  { id: C1, role: 'CUSTOMER' },
  { id: T1, role: 'TECHNICIAN' },
  { id: ADMIN, role: 'TECH_ADMIN' },
  { id: ADMIN, role: 'SUPER_ADMIN' },
  undefined,
];

before(async () => {
  const { rows } = await pool.query(`SELECT current_setting('search_path') AS path`);
  assert.equal(rows[0].path, own.schema);
});

after(async () => {
  await pool.end();
  await own.drop();
});

/** 09:00–17:00 weekdays, three bays, technicians T1 and T2, customer C1 with one car. */
beforeEach(async () => {
  await pool.query(`TRUNCATE ${[...TABLES, 'service_type'].join(', ')}`);
  await pool.query(
    `INSERT INTO garage_config (time_zone, operating_days, opening_time, closing_time,
       horizon_days, deposit_percent, self_cancel_minutes, max_active_bookings,
       max_checkout_holds, no_show_grace_minutes)
     VALUES ('Europe/London', 'MON-FRI', '09:00', '17:00', 60, 10, 120, 2, 1, 30)`,
  );
  await pool.query('INSERT INTO bay (bay_number) VALUES (1), (2), (3)');
  await pool.query(
    `INSERT INTO app_user (id, email, role, status) VALUES
       ($1, 't94b-admin@test.invalid', 'GARAGE_ADMIN', 'ACTIVE'),
       ($2, 't94b-tech1@test.invalid', 'TECHNICIAN', 'ACTIVE'),
       ($3, 't94b-tech2@test.invalid', 'TECHNICIAN', 'ACTIVE')`,
    [ADMIN, T1, T2],
  );
  await pool.query(
    `INSERT INTO staff_profile (user_id, full_name) VALUES ($1, 'Tech One'), ($2, 'Tech Two')`,
    [T1, T2],
  );
  await pool.query(
    `INSERT INTO app_user (id, email, role, status, email_verified_at)
     VALUES ($1, 't94b-customer@test.invalid', 'CUSTOMER', 'ACTIVE', now())`,
    [C1],
  );
  await pool.query(
    `INSERT INTO customer_profile (user_id, full_name, phone_number)
     VALUES ($1, 'Cara Customer', '+447700900094')`,
    [C1],
  );
  await pool.query(
    `INSERT INTO vehicle (id, owner_id, registration_number, make, model, manufacture_year, fuel_type)
     VALUES ($1, $2, 'T94 ADM', 'Ford', 'Focus', 2020, 'PETROL'),
            ($3, $2, 'T94 TWO', 'Kia', 'Ceed', 2021, 'PETROL')`,
    [CAR, C1, CAR2],
  );
  await pool.query(
    `INSERT INTO service_type (id, name, duration_minutes, price_pence, is_active)
     VALUES ($1, 'Full service', 60, 6000, true)`,
    [SERVICE],
  );
});

/**
 * A booking for C1's car (or `car`). Give `day` and `time` (London), or `minutesFromNow` for one
 * whose start is that far from the database clock (negative = already started).
 */
async function book({
  day,
  time,
  minutesFromNow,
  bay = 1,
  technician = T1,
  status = 'CONFIRMED',
  car = CAR,
}) {
  const start =
    minutesFromNow === undefined
      ? (
          await pool.query(`SELECT ($1::date + $2::time) AT TIME ZONE 'Europe/London' AS t`, [
            day,
            time,
          ])
        ).rows[0].t
      : (
          await pool.query(
            `SELECT date_trunc('minute', now()) + make_interval(mins => $1::int) AS t`,
            [minutesFromNow],
          )
        ).rows[0].t;
  const { rows } = await pool.query(
    `INSERT INTO booking (customer_id, vehicle_id, created_by, service_type_id,
       service_name_snapshot, duration_minutes_snapshot, price_pence_snapshot, deposit_pence,
       balance_pence, registration_snapshot, day, start_at, end_at, bay_number, technician_id,
       status, balance_status, confirmed_at)
     VALUES ($1, $2, $1, $3, 'Full service', 60, 6000, 600, 5400, 'T94 ADM',
       ($4::timestamptz AT TIME ZONE 'Europe/London')::date, $4, $4 + interval '60 minutes',
       $5, $6, $7, 'DEPOSIT_PAID', now())
     RETURNING id`,
    [C1, car, SERVICE, start, bay, technician, status],
  );
  return rows[0].id;
}

/** Future dates by the database clock in London: the next two weekdays, a Saturday, and
 * today. */
async function dates() {
  const { rows } = await pool.query(
    `SELECT to_char(d, 'YYYY-MM-DD') AS day, EXTRACT(ISODOW FROM d)::int AS dow
     FROM generate_series((now() AT TIME ZONE 'Europe/London')::date,
                          (now() AT TIME ZONE 'Europe/London')::date + 13, interval '1 day') AS d
     ORDER BY d`,
  );
  const future = rows.slice(1);
  const weekdays = future.filter((r) => r.dow <= 5).map((r) => r.day);
  return {
    today: rows[0].day,
    first: weekdays[0],
    second: weekdays[1],
    saturday: future.find((r) => r.dow === 6).day,
  };
}

/** The instant of `time` London on `day`, as an ISO 8601 string with an offset. */
async function at(day, time) {
  const { rows } = await pool.query(
    `SELECT ($1::date + $2::time) AT TIME ZONE 'Europe/London' AS t`,
    [day, time],
  );
  return rows[0].t.toISOString();
}

async function row(id) {
  const { rows } = await pool.query(
    `SELECT status, balance_status, technician_id, bay_number, to_char(day, 'YYYY-MM-DD') AS day,
            start_at, end_at, no_show_marked_at, cancelled_at, cancelled_by,
            cancellation_reason, cancellation_refund_percent
     FROM booking WHERE id = $1`,
    [id],
  );
  return rows[0];
}

async function auditsFor(id) {
  const { rows } = await pool.query(
    `SELECT action, from_state, to_state, reason, actor_user_id, actor_role_snapshot
     FROM audit_event WHERE entity_id = $1 ORDER BY occurred_at`,
    [id],
  );
  return rows;
}

/** The deposit T-41 leaves on a confirmed booking: SUCCEEDED, with its invoice. */
async function paidDeposit(bookingId, amountPence = 600) {
  const { rows } = await pool.query(
    `INSERT INTO payment_transaction (booking_id, type, status, amount_pence, idempotency_key,
       gateway_tx_ref, completed_at)
     VALUES ($1, 'DEPOSIT', 'SUCCEEDED', $2, $3, $4, now()) RETURNING id`,
    [bookingId, amountPence, `${bookingId}:DEPOSIT`, `ch_${bookingId.slice(0, 8)}`],
  );
  await pool.query(
    `INSERT INTO invoice (invoice_number, document_type, transaction_id, booking_id,
       customer_name_snapshot, billing_address_snapshot, registration_snapshot,
       service_name_snapshot, amount_pence)
     VALUES ('INV-' || $3, 'INVOICE', $1, $2, 'Cara Customer', '9 Mill Lane', 'T94 ADM',
       'Full service', $4)`,
    [rows[0].id, bookingId, bookingId.slice(0, 6), amountPence],
  );
  return rows[0].id;
}

/** A fake gateway for refunds: `answer` is 'ok', 'declined' or an error to throw. */
function fakeGateway(answer = 'ok') {
  const calls = [];
  return {
    calls,
    async refund(input) {
      calls.push(input);
      if (answer instanceof Error) throw answer;
      if (answer === 'declined') return { status: 'FAILED', failureCode: 'refund_failed' };
      return { status: 'SUCCEEDED', refundRef: `rf_${input.bookingId.slice(0, 8)}`, ...input };
    },
  };
}
const paymentDeps = (gateway) => ({
  gateway,
  tokenCrypto: createTokenCrypto({ tokenEncryptionKey: '94'.repeat(32) }),
});

async function refunds(bookingId) {
  const { rows } = await pool.query(
    `SELECT status, amount_pence, reason, processed_by FROM payment_transaction
     WHERE booking_id = $1 AND type = 'DEPOSIT_REFUND'`,
    [bookingId],
  );
  return rows;
}

async function creditNotes(bookingId) {
  const { rows } = await pool.query(
    `SELECT invoice_number, amount_pence FROM invoice
     WHERE booking_id = $1 AND document_type = 'CREDIT_NOTE'`,
    [bookingId],
  );
  return rows;
}

describe('T-94 / US-BK-16: markNoShow', () => {
  test('US-BK-16 AC1, TR-07, BR-40: past start + grace, it becomes NO_SHOW; the deposit is kept', async () => {
    const id = await book({ minutesFromNow: -31 });
    await bookings.markNoShow(id, GARAGE_ADMIN);
    const b = await row(id);
    assert.equal(b.status, 'NO_SHOW');
    assert.equal(b.balance_status, 'DEPOSIT_PAID', 'no balance is due or charged');
    assert.ok(b.no_show_marked_at);
    assert.deepEqual(await auditsFor(id), [
      {
        action: 'BOOKING_NO_SHOW',
        from_state: 'CONFIRMED',
        to_state: 'NO_SHOW',
        reason: null,
        actor_user_id: ADMIN,
        actor_role_snapshot: 'GARAGE_ADMIN',
      },
    ]);
  });

  test('BR-40, CFG-15: within the grace period it is too early (409)', async () => {
    const id = await book({ minutesFromNow: -29 });
    await assert.rejects(bookings.markNoShow(id, GARAGE_ADMIN), (e) => {
      assert.ok(e instanceof ConflictError);
      assert.equal(e.message, 'too_early');
      return true;
    });
    assert.equal((await row(id)).status, 'CONFIRMED');
    assert.deepEqual(await auditsFor(id), []);
  });

  test('BR-40: the grace comes from the garage settings', async () => {
    await pool.query('UPDATE garage_config SET no_show_grace_minutes = 0');
    const id = await book({ minutesFromNow: -1 });
    await bookings.markNoShow(id, GARAGE_ADMIN);
    assert.equal((await row(id)).status, 'NO_SHOW');
  });

  test('BR-40: only a CONFIRMED booking (409 otherwise, unchanged)', async () => {
    for (const status of ['REASSIGNMENT_REQUIRED', 'COMPLETED', 'NO_SHOW', 'CANCELLED_ADMIN']) {
      const id = await book({ minutesFromNow: -120, status, bay: 2 });
      await assert.rejects(bookings.markNoShow(id, GARAGE_ADMIN), {
        name: 'ConflictError',
        message: 'not_confirmed',
      });
      assert.equal((await row(id)).status, status);
      await pool.query('DELETE FROM booking WHERE id = $1', [id]);
    }
  });

  test('MS-BK-09 [Sec]: only a garage admin may mark a no-show (403, unchanged)', async () => {
    const id = await book({ minutesFromNow: -60 });
    for (const actor of NOT_ADMINS) {
      await assert.rejects(bookings.markNoShow(id, actor), ForbiddenError);
    }
    assert.equal((await row(id)).status, 'CONFIRMED');
  });

  test('an unknown or malformed booking ID is not found (404)', async () => {
    await assert.rejects(
      bookings.markNoShow('00000000-0000-4000-8000-00000000dead', GARAGE_ADMIN),
      NotFoundError,
    );
    await assert.rejects(bookings.markNoShow("1' OR '1'='1", GARAGE_ADMIN), NotFoundError);
  });

  test('BR-44: marking twice refuses the second time and audits once', async () => {
    const id = await book({ minutesFromNow: -45 });
    await bookings.markNoShow(id, GARAGE_ADMIN);
    await assert.rejects(bookings.markNoShow(id, GARAGE_ADMIN), ConflictError);
    assert.equal((await auditsFor(id)).length, 1);
  });
});

describe('T-94 / US-BK-13: cancelAsAdmin', () => {
  const cancel = (id, input, deps = fakeGateway()) =>
    actions.cancelAsAdmin(id, input, GARAGE_ADMIN, { paymentDeps: paymentDeps(deps) });

  test('US-BK-13 AC1, TR-10, F/C-2.2: CANCELLED_ADMIN with reason and %, then the refund and credit note', async () => {
    const id = await book({ minutesFromNow: 24 * 60 });
    await paidDeposit(id);
    const gateway = fakeGateway();
    const result = await cancel(
      id,
      { refundPercent: 50, reason: '  Ramp out of action  ' },
      gateway,
    );
    assert.deepEqual(result, { refund: 'SUCCEEDED' });

    const b = await row(id);
    assert.equal(b.status, 'CANCELLED_ADMIN');
    assert.equal(b.cancellation_reason, 'Ramp out of action', 'trimmed');
    assert.equal(b.cancellation_refund_percent, 50);
    assert.equal(b.cancelled_by, ADMIN);
    assert.ok(b.cancelled_at);

    assert.equal(gateway.calls[0].amountPence, 300, '50% of 600p');
    assert.deepEqual(await refunds(id), [
      { status: 'SUCCEEDED', amount_pence: 300, reason: 'Ramp out of action', processed_by: ADMIN },
    ]);
    const notes = await creditNotes(id);
    assert.equal(notes.length, 1);
    assert.match(notes[0].invoice_number, /^CN-\d{6}$/);
    assert.equal(notes[0].amount_pence, 300);

    const [event] = await auditsFor(id);
    assert.deepEqual(event, {
      action: 'BOOKING_CANCELLED_BY_ADMIN',
      from_state: 'CONFIRMED',
      to_state: 'CANCELLED_ADMIN',
      reason: 'Ramp out of action',
      actor_user_id: ADMIN,
      actor_role_snapshot: 'GARAGE_ADMIN',
    });
  });

  test('BR-26, TR-10: a flagged booking can be cancelled too, with a full refund (BP-03)', async () => {
    const id = await book({ minutesFromNow: 24 * 60, status: 'REASSIGNMENT_REQUIRED' });
    await paidDeposit(id);
    await cancel(id, { refundPercent: 100, reason: 'No technician' });
    assert.equal((await row(id)).status, 'CANCELLED_ADMIN');
    assert.equal((await refunds(id))[0].amount_pence, 600);
  });

  test('F/C-2.2: at 0% the deposit is kept: no refund row and no gateway call', async () => {
    const id = await book({ minutesFromNow: 24 * 60 });
    await paidDeposit(id);
    const gateway = fakeGateway();
    assert.deepEqual(await cancel(id, { refundPercent: 0, reason: 'Late request' }, gateway), {
      refund: 'NONE',
    });
    assert.equal((await row(id)).cancellation_refund_percent, 0);
    assert.deepEqual(await refunds(id), []);
    assert.equal(gateway.calls.length, 0);
  });

  test('BR-26: no cancellation window; a booking that has started can still be cancelled', async () => {
    const id = await book({ minutesFromNow: -10 });
    await cancel(id, { refundPercent: 0, reason: 'Customer phoned' });
    assert.equal((await row(id)).status, 'CANCELLED_ADMIN');
  });

  test('BR-28: a declined refund leaves the booking cancelled and the refund FAILED', async () => {
    const id = await book({ minutesFromNow: 24 * 60 });
    await paidDeposit(id);
    const result = await cancel(
      id,
      { refundPercent: 100, reason: 'Closed' },
      fakeGateway('declined'),
    );
    assert.deepEqual(result, { refund: 'FAILED' });
    assert.equal((await row(id)).status, 'CANCELLED_ADMIN');
    assert.equal((await refunds(id))[0].status, 'FAILED');
    assert.deepEqual(await creditNotes(id), []);
  });

  test('BR-28, F/C-8: a gateway that cannot be reached leaves the refund PENDING; still cancelled', async () => {
    const id = await book({ minutesFromNow: 24 * 60 });
    await paidDeposit(id);
    const result = await cancel(
      id,
      { refundPercent: 100, reason: 'Closed' },
      fakeGateway(new GatewayError('GATEWAY_TIMEOUT')),
    );
    assert.deepEqual(result, { refund: 'UNKNOWN' });
    assert.equal((await row(id)).status, 'CANCELLED_ADMIN');
    assert.equal((await refunds(id))[0].status, 'PENDING');
  });

  test('BR-04: once cancelled, the bay and technician are free for a new booking', async () => {
    const id = await book({ minutesFromNow: 24 * 60, bay: 1, technician: T1 });
    await cancel(id, { refundPercent: 0, reason: 'Closed' });
    // The exclusion constraints only cover active bookings: the same bay and technician fit.
    await book({ minutesFromNow: 24 * 60, bay: 1, technician: T1 });
  });

  test('BR-26: no paid deposit (none was taken): cancelled, nothing to refund', async () => {
    const id = await book({ minutesFromNow: 24 * 60 });
    assert.deepEqual(await cancel(id, { refundPercent: 100, reason: 'Closed' }), {
      refund: 'NONE',
    });
    assert.equal((await row(id)).status, 'CANCELLED_ADMIN');
  });

  test('BR-26: the reason is required and the refund a whole 0 to 100 (400, unchanged)', async () => {
    const id = await book({ minutesFromNow: 24 * 60 });
    for (const input of [
      { refundPercent: 50, reason: '' },
      { refundPercent: 50, reason: '   ' },
      { refundPercent: 50 },
      { refundPercent: 50, reason: 'x'.repeat(501) },
      { refundPercent: -1, reason: 'Closed' },
      { refundPercent: 101, reason: 'Closed' },
      { refundPercent: 12.5, reason: 'Closed' },
      { refundPercent: '50', reason: 'Closed' },
      undefined,
    ]) {
      await assert.rejects(cancel(id, input), ValidationError);
    }
    assert.equal((await row(id)).status, 'CONFIRMED');
  });

  test('BR-26: only CONFIRMED or REASSIGNMENT_REQUIRED (409, unchanged, nothing refunded)', async () => {
    for (const status of [
      'COMPLETED',
      'NO_SHOW',
      'CUSTOMER_CANCELLED',
      'CANCELLED_ADMIN',
      'UNRESOLVED',
    ]) {
      const id = await book({ minutesFromNow: 24 * 60, status, bay: 2 });
      await paidDeposit(id);
      await assert.rejects(cancel(id, { refundPercent: 100, reason: 'Closed' }), {
        name: 'ConflictError',
        message: 'not_cancellable',
      });
      assert.equal((await row(id)).status, status);
      assert.deepEqual(await refunds(id), []);
      await pool.query('DELETE FROM invoice WHERE booking_id = $1', [id]);
      await pool.query('DELETE FROM payment_transaction WHERE booking_id = $1', [id]);
      await pool.query('DELETE FROM booking WHERE id = $1', [id]);
    }
  });

  test('MS-BK-09 [Sec]: only a garage admin may cancel for the garage (403, unchanged)', async () => {
    const id = await book({ minutesFromNow: 24 * 60 });
    for (const actor of NOT_ADMINS) {
      await assert.rejects(
        bookings.cancelAsAdmin(id, { refundPercent: 100, reason: 'Closed' }, actor),
        ForbiddenError,
      );
    }
    assert.equal((await row(id)).status, 'CONFIRMED');
  });

  test('BR-17: cancelling twice refuses the second time; one refund, one credit note', async () => {
    const id = await book({ minutesFromNow: 24 * 60 });
    await paidDeposit(id);
    await cancel(id, { refundPercent: 100, reason: 'Closed' });
    await assert.rejects(cancel(id, { refundPercent: 100, reason: 'Closed' }), ConflictError);
    assert.equal((await refunds(id)).length, 1);
    assert.equal((await creditNotes(id)).length, 1);
  });

  test('two admins cancelling the same booking at once: one wins, one refund', async () => {
    const id = await book({ minutesFromNow: 24 * 60 });
    await paidDeposit(id);
    const results = await Promise.allSettled([
      cancel(id, { refundPercent: 100, reason: 'First' }),
      cancel(id, { refundPercent: 50, reason: 'Second' }),
    ]);
    assert.deepEqual(results.map((r) => r.status).sort(), ['fulfilled', 'rejected']);
    assert.ok(results.find((r) => r.status === 'rejected').reason instanceof ConflictError);
    assert.equal((await refunds(id)).length, 1);
  });

  test('BR-18: refused inside an open transaction, before anything changes', async () => {
    const id = await book({ minutesFromNow: 24 * 60 });
    const { withTransaction } = await import('../../../shared/db.js');
    await assert.rejects(
      withTransaction(() =>
        bookings.cancelAsAdmin(id, { refundPercent: 0, reason: 'x' }, GARAGE_ADMIN),
      ),
      /owns its transactions/,
    );
    assert.equal((await row(id)).status, 'CONFIRMED');
  });
});

/** Records `technician` as unavailable over the hour from `minutesFromNow`. */
async function unavailable(technician, minutesFromNow, minutes = 60) {
  await pool.query(
    `INSERT INTO technician_unavailability (technician_id, start_at, end_at, category, created_by)
     VALUES ($1, date_trunc('minute', now()) + make_interval(mins => $2::int),
                 date_trunc('minute', now()) + make_interval(mins => $2::int + $3::int), 'LEAVE', $4)`,
    [technician, minutesFromNow, minutes, ADMIN],
  );
}

describe('T-94 / US-BK-12: reassign', () => {
  const DAY = 24 * 60;

  test('US-BK-12 AC1, TR-05: a flagged booking given a free technician is CONFIRMED again', async () => {
    const id = await book({ minutesFromNow: DAY, status: 'REASSIGNMENT_REQUIRED' });
    const before = await row(id);
    await bookings.reassign(id, { technicianId: T2, reason: 'T1 off sick' }, GARAGE_ADMIN);
    const after = await row(id);
    assert.equal(after.status, 'CONFIRMED');
    assert.equal(after.technician_id, T2);
    assert.equal(after.bay_number, before.bay_number, 'same bay');
    assert.deepEqual(after.start_at, before.start_at, 'same time');
    assert.deepEqual(await auditsFor(id), [
      {
        action: 'BOOKING_REASSIGNED',
        from_state: 'REASSIGNMENT_REQUIRED',
        to_state: 'CONFIRMED',
        reason: 'T1 off sick',
        actor_user_id: ADMIN,
        actor_role_snapshot: 'GARAGE_ADMIN',
      },
    ]);
  });

  test('BR-47: a CONFIRMED booking can be reassigned to make room; it stays CONFIRMED', async () => {
    const id = await book({ minutesFromNow: DAY });
    await bookings.reassign(id, { technicianId: T2, reason: 'Make room' }, GARAGE_ADMIN);
    const b = await row(id);
    assert.equal(b.status, 'CONFIRMED');
    assert.equal(b.technician_id, T2);
    assert.equal((await auditsFor(id))[0].from_state, 'CONFIRMED');
  });

  test('EC-24, BR-35: the original technician is allowed again once free', async () => {
    const id = await book({ minutesFromNow: DAY, status: 'REASSIGNMENT_REQUIRED' });
    await bookings.reassign(id, { technicianId: T1, reason: 'Leave cancelled' }, GARAGE_ADMIN);
    assert.equal((await row(id)).status, 'CONFIRMED');
  });

  test('BR-06: a technician with an overlapping booking is not free (409, unchanged)', async () => {
    const id = await book({ minutesFromNow: DAY, status: 'REASSIGNMENT_REQUIRED' });
    await book({ minutesFromNow: DAY + 30, bay: 2, technician: T2 });
    await assert.rejects(bookings.reassign(id, { technicianId: T2, reason: 'x' }, GARAGE_ADMIN), {
      name: 'ConflictError',
      message: 'technician_not_free',
    });
    const b = await row(id);
    assert.equal(b.status, 'REASSIGNMENT_REQUIRED');
    assert.equal(b.technician_id, T1);
    assert.deepEqual(await auditsFor(id), []);
  });

  test('BR-06: a technician who is unavailable then is not free (409)', async () => {
    const id = await book({ minutesFromNow: DAY, status: 'REASSIGNMENT_REQUIRED' });
    await unavailable(T2, DAY - 30, 45);
    await assert.rejects(bookings.reassign(id, { technicianId: T2, reason: 'x' }, GARAGE_ADMIN), {
      message: 'technician_not_free',
    });
  });

  test('BR-06: a disabled account, or one that is not a technician, is not free (409)', async () => {
    const id = await book({ minutesFromNow: DAY, status: 'REASSIGNMENT_REQUIRED' });
    await pool.query(`UPDATE app_user SET status = 'DISABLED' WHERE id = $1`, [T2]);
    await assert.rejects(bookings.reassign(id, { technicianId: T2, reason: 'x' }, GARAGE_ADMIN), {
      message: 'technician_not_free',
    });
    await assert.rejects(
      bookings.reassign(id, { technicianId: ADMIN, reason: 'x' }, GARAGE_ADMIN),
      { message: 'technician_not_free' },
    );
  });

  test('BR-36: once the booking has started it can no longer be reassigned (409)', async () => {
    const id = await book({ minutesFromNow: -5, status: 'REASSIGNMENT_REQUIRED' });
    await assert.rejects(bookings.reassign(id, { technicianId: T2, reason: 'x' }, GARAGE_ADMIN), {
      name: 'ConflictError',
      message: 'started',
    });
    assert.equal((await row(id)).status, 'REASSIGNMENT_REQUIRED');
  });

  test('BR-35: only CONFIRMED or REASSIGNMENT_REQUIRED (409)', async () => {
    for (const status of ['COMPLETED', 'NO_SHOW', 'CANCELLED_ADMIN', 'UNRESOLVED']) {
      const id = await book({ minutesFromNow: DAY, status, bay: 3 });
      await assert.rejects(bookings.reassign(id, { technicianId: T2, reason: 'x' }, GARAGE_ADMIN), {
        message: 'not_movable',
      });
      await pool.query('DELETE FROM booking WHERE id = $1', [id]);
    }
  });

  test('BR-44: a reason and a technician are required (400)', async () => {
    const id = await book({ minutesFromNow: DAY, status: 'REASSIGNMENT_REQUIRED' });
    for (const input of [
      { technicianId: T2 },
      { technicianId: T2, reason: ' ' },
      { reason: 'x' },
      { technicianId: 'T2', reason: 'x' },
      undefined,
    ]) {
      await assert.rejects(bookings.reassign(id, input, GARAGE_ADMIN), ValidationError);
    }
  });

  test('MS-BK-09 [Sec]: only a garage admin may reassign (403, unchanged)', async () => {
    const id = await book({ minutesFromNow: DAY, status: 'REASSIGNMENT_REQUIRED' });
    for (const actor of NOT_ADMINS) {
      await assert.rejects(
        bookings.reassign(id, { technicianId: T2, reason: 'x' }, actor),
        ForbiddenError,
      );
    }
    assert.equal((await row(id)).technician_id, T1);
  });

  test('BR-12: two flagged bookings at the same time both given T2 at once: one wins', async () => {
    const a = await book({ minutesFromNow: DAY, status: 'REASSIGNMENT_REQUIRED', bay: 1 });
    // A second flagged booking at the same hour needs its own technician (exclusion constraint).
    await pool.query(
      `INSERT INTO app_user (id, email, role, status) VALUES ($1, 't94b-tech3@test.invalid', 'TECHNICIAN', 'ACTIVE')`,
      ['00000000-0000-4000-8000-0000000094e3'],
    );
    await pool.query(`INSERT INTO staff_profile (user_id, full_name) VALUES ($1, 'Tech Three')`, [
      '00000000-0000-4000-8000-0000000094e3',
    ]);
    const b = await book({
      minutesFromNow: DAY,
      status: 'REASSIGNMENT_REQUIRED',
      bay: 2,
      technician: '00000000-0000-4000-8000-0000000094e3',
    });
    const results = await Promise.allSettled([
      bookings.reassign(a, { technicianId: T2, reason: 'x' }, GARAGE_ADMIN),
      bookings.reassign(b, { technicianId: T2, reason: 'x' }, GARAGE_ADMIN),
    ]);
    assert.deepEqual(results.map((r) => r.status).sort(), ['fulfilled', 'rejected']);
    assert.equal(
      results.find((r) => r.status === 'rejected').reason.message,
      'technician_not_free',
    );
    const { rows } = await pool.query(
      `SELECT count(*)::int AS n FROM booking WHERE technician_id = $1`,
      [T2],
    );
    assert.equal(rows[0].n, 1);
  });
});

describe('T-94 / US-BK-12: reschedule', () => {
  const moveAs = (actor, id, input) =>
    bookings.reschedule(id, { technicianId: T2, reason: 'Moved with customer', ...input }, actor);
  const move = (id, input) => moveAs(GARAGE_ADMIN, id, input);

  test('US-BK-12 AC1, TR-05, F/C-3.1: a flagged booking moved to a new date and time is CONFIRMED', async () => {
    const { first, second } = await dates();
    const id = await book({ day: first, time: '09:00', status: 'REASSIGNMENT_REQUIRED', bay: 2 });
    const startAt = await at(second, '14:00');
    await move(id, { startAt });

    const b = await row(id);
    assert.equal(b.status, 'CONFIRMED');
    assert.equal(b.day, second);
    assert.equal(b.start_at.toISOString(), startAt);
    assert.equal(b.end_at.getTime() - b.start_at.getTime(), 60 * 60 * 1000, 'duration snapshot');
    assert.equal(b.technician_id, T2);
    assert.equal(b.bay_number, 2, 'BR-10: the current bay is kept when free');

    const [event] = await auditsFor(id);
    assert.equal(event.action, 'BOOKING_RESCHEDULED');
    assert.equal(event.from_state, 'REASSIGNMENT_REQUIRED');
    assert.equal(event.to_state, 'CONFIRMED');
    assert.equal(event.reason, 'Moved with customer');
  });

  test('BR-47: a CONFIRMED booking moved to make room stays CONFIRMED; same technician allowed', async () => {
    const { first } = await dates();
    const id = await book({ day: first, time: '09:00' });
    await move(id, { startAt: await at(first, '10:00'), technicianId: T1 });
    const b = await row(id);
    assert.equal(b.status, 'CONFIRMED');
    assert.equal(b.technician_id, T1, 'its own old slot does not block it');
  });

  test('BR-10: if the current bay is busy then, the lowest free bay', async () => {
    const { first, second } = await dates();
    const id = await book({ day: first, time: '09:00', bay: 1, technician: T1 });
    await book({ day: second, time: '11:00', bay: 1, technician: T2, car: CAR2 });
    await move(id, { startAt: await at(second, '11:00'), technicianId: T1 });
    assert.equal((await row(id)).bay_number, 2);
  });

  test('BR-05: no free bay at the new time is a conflict (409, unchanged)', async () => {
    const { first, second } = await dates();
    const id = await book({ day: first, time: '09:00', bay: 1, technician: T1 });
    await pool.query('UPDATE bay SET is_active = false WHERE bay_number IN (2, 3)');
    await book({ day: second, time: '11:00', bay: 1, technician: T2, car: CAR2 });
    await assert.rejects(move(id, { startAt: await at(second, '11:00'), technicianId: T1 }), {
      name: 'ConflictError',
      message: 'slot_taken',
    });
    assert.equal((await row(id)).day, first);
  });

  test('BR-35, BR-01: a weekend, a closed day, today or past the horizon is refused (400)', async () => {
    const { first, second, saturday, today } = await dates();
    const id = await book({ day: first, time: '09:00', status: 'REASSIGNMENT_REQUIRED' });
    await pool.query(`INSERT INTO calendar_day (day, is_closed) VALUES ($1, true)`, [second]);
    const { rows } = await pool.query(
      `SELECT to_char((now() AT TIME ZONE 'Europe/London')::date + 61, 'YYYY-MM-DD') AS day`,
    );
    for (const day of [saturday, second, today, rows[0].day]) {
      await assert.rejects(move(id, { startAt: await at(day, '10:00') }), (e) => {
        assert.ok(e instanceof ValidationError, day);
        assert.ok(e.fields.startAt);
        return true;
      });
    }
    assert.equal((await row(id)).status, 'REASSIGNMENT_REQUIRED');
  });

  test('BR-35, BR-02: a start before opening, off the hour, or ending after closing is refused (400)', async () => {
    const { first, second } = await dates();
    const id = await book({ day: first, time: '09:00' });
    for (const time of ['08:00', '10:30', '16:30', '17:00']) {
      await assert.rejects(move(id, { startAt: await at(second, time) }), ValidationError);
    }
  });

  test('BR-35, BR-07: the vehicle already booked at the new time is refused (400)', async () => {
    const { first, second } = await dates();
    const id = await book({ day: first, time: '09:00' });
    await book({ day: second, time: '13:00', bay: 3, technician: T1 });
    await assert.rejects(move(id, { startAt: await at(second, '13:00') }), (e) => {
      assert.ok(e instanceof ValidationError);
      assert.match(e.fields.startAt, /vehicle/);
      return true;
    });
  });

  test('BR-06: a technician who is not free at the new time is a conflict (409)', async () => {
    const { first, second } = await dates();
    const id = await book({ day: first, time: '09:00' });
    await pool.query(
      `INSERT INTO technician_unavailability (technician_id, start_at, end_at, category, created_by)
       VALUES ($1, $2, $3, 'LEAVE', $4)`,
      [T2, await at(second, '09:00'), await at(second, '17:00'), ADMIN],
    );
    await assert.rejects(move(id, { startAt: await at(second, '10:00') }), {
      name: 'ConflictError',
      message: 'technician_not_free',
    });
  });

  test('BR-36: a booking that has started cannot be rescheduled (409)', async () => {
    const { second } = await dates();
    const id = await book({ minutesFromNow: -5, status: 'REASSIGNMENT_REQUIRED' });
    await assert.rejects(move(id, { startAt: await at(second, '10:00') }), {
      message: 'started',
    });
  });

  test('BR-35: only CONFIRMED or REASSIGNMENT_REQUIRED (409)', async () => {
    const { first, second } = await dates();
    const id = await book({ day: first, time: '09:00', status: 'COMPLETED' });
    await assert.rejects(move(id, { startAt: await at(second, '10:00') }), {
      message: 'not_movable',
    });
  });

  test('a start that is not an ISO 8601 instant with an offset, or no reason, is refused (400)', async () => {
    const { first, second } = await dates();
    const id = await book({ day: first, time: '09:00' });
    for (const startAt of [undefined, '', `${second} 10:00`, `${second}T10:00:00`, 'tomorrow']) {
      await assert.rejects(move(id, { startAt }), ValidationError);
    }
    await assert.rejects(
      move(id, { startAt: await at(second, '10:00'), reason: '' }),
      ValidationError,
    );
  });

  test('MS-BK-09 [Sec]: only a garage admin may reschedule (403, unchanged)', async () => {
    const { first, second } = await dates();
    const id = await book({ day: first, time: '09:00' });
    const startAt = await at(second, '10:00');
    for (const actor of NOT_ADMINS) {
      await assert.rejects(moveAs(actor, id, { startAt }), ForbiddenError);
    }
    assert.equal((await row(id)).day, first);
  });

  test('BR-12: two bookings moved into the same slot with T2 at once: one wins, no deadlock', async () => {
    const { first, second } = await dates();
    const startAt = await at(second, '11:00');
    // One move starts a little later each round (0 to 5 ms, taking turns) until their
    // reads overlap; without the day lock both would pass the technician check.
    const later = (ms, run) => new Promise((resolve) => setTimeout(resolve, ms)).then(run);
    for (let round = 0; round < 24; round += 1) {
      await pool.query('TRUNCATE booking, audit_event');
      // Each keeps its own bay (1 and 2), so only the day lock keeps them apart. a locks
      // both days, b only the second: the same order, earliest first.
      const a = await book({ day: first, time: '09:00', technician: T1, bay: 1 });
      const b = await book({ day: second, time: '15:00', technician: T1, bay: 2, car: CAR2 });
      const wait = Math.floor(round / 2) % 6;
      const results = await Promise.allSettled([
        later(round % 2 === 0 ? wait : 0, () => move(a, { startAt })),
        later(round % 2 === 1 ? wait : 0, () => move(b, { startAt })),
      ]);
      assert.deepEqual(
        results.map((r) => r.status).sort(),
        ['fulfilled', 'rejected'],
        `round ${round}`,
      );
      const lost = results.find((r) => r.status === 'rejected').reason;
      assert.equal(lost.message, 'technician_not_free', `round ${round}: ${lost}`);
    }
  });
});
