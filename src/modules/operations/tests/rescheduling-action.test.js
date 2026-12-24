// T-58.3, US-BK-12, BR-02, BR-35, BR-44, BR-45, BR-47, W-32, #96
// Verify administrator-controlled booking rescheduling.

import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { after, before, beforeEach, describe, test } from 'node:test';

import { createOwnSchema } from '../../bookings/tests/helpers/own-schema.js';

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

const own = await createOwnSchema('t58_rescheduling', TABLES);

const { pool } = await import('../../../shared/db.js');

const { rescheduleBooking } = await import('../rescheduling-service.js');

const { resolveAppointmentStart } = await import('../rescheduling-repository.js');

const { ConflictError, ForbiddenError, NotFoundError, ValidationError } =
  await import('../../../shared/errors.js');

const administrator = {
  id: randomUUID(),
  role: 'GARAGE_ADMIN',
};

const technicianA = randomUUID();
const technicianB = randomUUID();
const customerId = randomUUID();
const vehicleA = randomUUID();
const vehicleB = randomUUID();
const serviceId = randomUUID();

before(async () => {
  const { rows } = await pool.query(
    `SELECT current_database() AS database_name,
            current_setting('search_path') AS path`,
  );

  assert.equal(rows[0].database_name, 'garage_test');
  assert.equal(rows[0].path, own.schema);
});

after(async () => {
  try {
    await pool.end();
  } finally {
    await own.drop();
  }
});

beforeEach(async () => {
  await pool.query(`TRUNCATE ${[...TABLES, 'service_type'].join(', ')}`);

  await pool.query(`
    INSERT INTO garage_config (
      time_zone, operating_days, opening_time, closing_time,
      horizon_days, deposit_percent, self_cancel_minutes,
      max_active_bookings, max_checkout_holds,
      no_show_grace_minutes
    )
    VALUES (
      'Europe/London', 'MON-FRI', '09:00', '17:00',
      60, 10, 120, 2, 1, 30
    )
  `);

  await pool.query(`
    INSERT INTO bay (bay_number)
    VALUES (1), (2), (3)
  `);

  await pool.query(
    `INSERT INTO app_user (id, email, role, status)
     VALUES
       ($1, 't58-reschedule-admin@test.invalid', 'GARAGE_ADMIN', 'ACTIVE'),
       ($2, 't58-reschedule-tech1@test.invalid', 'TECHNICIAN', 'ACTIVE'),
       ($3, 't58-reschedule-tech2@test.invalid', 'TECHNICIAN', 'ACTIVE')`,
    [administrator.id, technicianA, technicianB],
  );

  await pool.query(
    `INSERT INTO staff_profile (user_id, full_name)
     VALUES ($1, 'Technician A'), ($2, 'Technician B')`,
    [technicianA, technicianB],
  );

  await pool.query(
    `INSERT INTO app_user (
       id, email, role, status, email_verified_at
     )
     VALUES (
       $1, 't58-reschedule-customer@test.invalid',
       'CUSTOMER', 'ACTIVE', now()
     )`,
    [customerId],
  );

  await pool.query(
    `INSERT INTO customer_profile (
       user_id, full_name, phone_number
     )
     VALUES ($1, 'Synthetic Customer', '+447700900058')`,
    [customerId],
  );

  await pool.query(
    `INSERT INTO vehicle (
       id, owner_id, registration_number,
       make, model, manufacture_year, fuel_type
     )
     VALUES
       ($1, $2, 'T58 ONE', 'Ford', 'Focus', 2020, 'PETROL'),
       ($3, $2, 'T58 TWO', 'Kia', 'Ceed', 2021, 'PETROL')`,
    [vehicleA, customerId, vehicleB],
  );

  await pool.query(
    `INSERT INTO service_type (
       id, name, duration_minutes, price_pence, is_active
     )
     VALUES ($1, 'Full service', 60, 6000, true)`,
    [serviceId],
  );
});

async function appointmentDates() {
  const { rows } = await pool.query(`
    SELECT
      to_char(d, 'YYYY-MM-DD') AS day,
      EXTRACT(ISODOW FROM d)::int AS weekday
    FROM generate_series(
      (now() AT TIME ZONE 'Europe/London')::date + 1,
      (now() AT TIME ZONE 'Europe/London')::date + 14,
      interval '1 day'
    ) AS d
    ORDER BY d
  `);

  const weekdays = rows.filter((row) => row.weekday <= 5);

  return {
    first: weekdays[0].day,
    second: weekdays[1].day,
    saturday: rows.find((row) => row.weekday === 6).day,
  };
}

async function createBooking({
  day,
  time = '09:00',
  status = 'CONFIRMED',
  technician = technicianA,
  bay = 1,
  vehicle = vehicleA,
}) {
  const { rows } = await pool.query(
    `INSERT INTO booking (
       customer_id, vehicle_id, created_by, service_type_id,
       service_name_snapshot, duration_minutes_snapshot,
       price_pence_snapshot, deposit_pence, balance_pence,
       registration_snapshot, day, start_at, end_at,
       bay_number, technician_id, status,
       balance_status, confirmed_at
     )
     VALUES (
       $1, $2, $1, $3, 'Full service',
       60, 6000, 600, 5400, $4,
       $5::date,
       ($5::date + $6::time) AT TIME ZONE 'Europe/London',
       (($5::date + $6::time) AT TIME ZONE 'Europe/London')
         + interval '60 minutes',
       $7, $8, $9, 'DEPOSIT_PAID', now()
     )
     RETURNING id`,
    [
      customerId,
      vehicle,
      serviceId,
      vehicle === vehicleA ? 'T58 ONE' : 'T58 TWO',
      day,
      time,
      bay,
      technician,
      status,
    ],
  );

  return rows[0].id;
}

async function readBooking(id) {
  const { rows } = await pool.query(
    `SELECT
       technician_id, status, bay_number,
       to_char(day, 'YYYY-MM-DD') AS day,
       start_at, end_at, service_name_snapshot,
       duration_minutes_snapshot, price_pence_snapshot,
       deposit_pence, balance_pence,
       customer_id, vehicle_id
     FROM booking
     WHERE id = $1`,
    [id],
  );

  return rows[0];
}

async function readAudit(id) {
  const { rows } = await pool.query(
    `SELECT action, from_state, to_state,
            reason, actor_user_id, actor_role_snapshot
     FROM audit_event
     WHERE entity_id = $1
       AND action = 'BOOKING_RESCHEDULED'
     ORDER BY occurred_at`,
    [id],
  );

  return rows;
}

function submission(day, overrides = {}) {
  return {
    day,
    time: '14:00',
    technicianId: technicianB,
    reason: 'Customer requested an alternative appointment.',
    ...overrides,
  };
}

describe('T-58.3 successful booking rescheduling', () => {
  test('moves a confirmed booking to another operating day', async () => {
    const { first, second } = await appointmentDates();
    const id = await createBooking({ day: first });

    await rescheduleBooking(id, submission(second), administrator);

    const updated = await readBooking(id);

    assert.equal(updated.day, second);
    assert.equal(updated.status, 'CONFIRMED');
    assert.equal(updated.technician_id, technicianB);
  });

  test('restores a flagged booking to confirmed status', async () => {
    const { first, second } = await appointmentDates();

    const id = await createBooking({
      day: first,
      status: 'REASSIGNMENT_REQUIRED',
    });

    await rescheduleBooking(id, submission(second), administrator);

    assert.equal((await readBooking(id)).status, 'CONFIRMED');
  });

  test('allows rescheduling with the original technician', async () => {
    const { first, second } = await appointmentDates();
    const id = await createBooking({ day: first });

    await rescheduleBooking(id, submission(second, { technicianId: technicianA }), administrator);

    assert.equal((await readBooking(id)).technician_id, technicianA);
  });

  test('allows a different time on the same future day', async () => {
    const { first } = await appointmentDates();
    const id = await createBooking({ day: first });

    await rescheduleBooking(id, submission(first), administrator);

    const updated = await readBooking(id);

    const expected = await resolveAppointmentStart(first, '14:00', 'Europe/London');

    assert.equal(updated.start_at.toISOString(), expected);
  });

  test('preserves the original service duration', async () => {
    const { first, second } = await appointmentDates();
    const id = await createBooking({ day: first });

    await rescheduleBooking(id, submission(second), administrator);

    const updated = await readBooking(id);

    assert.equal(updated.end_at.getTime() - updated.start_at.getTime(), 60 * 60 * 1000);

    assert.equal(updated.duration_minutes_snapshot, 60);
  });

  test('preserves financial and service snapshots', async () => {
    const { first, second } = await appointmentDates();
    const id = await createBooking({ day: first });

    const original = await readBooking(id);

    await rescheduleBooking(id, submission(second), administrator);

    const updated = await readBooking(id);

    assert.equal(updated.service_name_snapshot, original.service_name_snapshot);

    assert.equal(updated.price_pence_snapshot, original.price_pence_snapshot);

    assert.equal(updated.deposit_pence, original.deposit_pence);
    assert.equal(updated.balance_pence, original.balance_pence);
  });

  test('preserves customer and vehicle ownership', async () => {
    const { first, second } = await appointmentDates();
    const id = await createBooking({ day: first });

    await rescheduleBooking(id, submission(second), administrator);

    const updated = await readBooking(id);

    assert.equal(updated.customer_id, customerId);
    assert.equal(updated.vehicle_id, vehicleA);
  });
});

describe('T-58.3 automatic bay allocation', () => {
  test('retains the existing bay when available', async () => {
    const { first, second } = await appointmentDates();

    const id = await createBooking({
      day: first,
      bay: 2,
    });

    await rescheduleBooking(id, submission(second), administrator);

    assert.equal((await readBooking(id)).bay_number, 2);
  });

  test('selects the lowest free bay when the existing bay is busy', async () => {
    const { first, second } = await appointmentDates();

    const id = await createBooking({
      day: first,
      bay: 1,
    });

    await createBooking({
      day: second,
      time: '14:00',
      technician: technicianB,
      bay: 1,
      vehicle: vehicleB,
    });

    await rescheduleBooking(id, submission(second, { technicianId: technicianA }), administrator);

    assert.equal((await readBooking(id)).bay_number, 2);
  });

  test('ignores a browser-supplied bay allocation', async () => {
    const { first, second } = await appointmentDates();
    const id = await createBooking({ day: first });

    await rescheduleBooking(id, submission(second, { bayNumber: 99 }), administrator);

    assert.equal((await readBooking(id)).bay_number, 1);
  });
});

describe('T-58.3 rescheduling audit recording', () => {
  test('records exactly one rescheduling audit event', async () => {
    const { first, second } = await appointmentDates();
    const id = await createBooking({ day: first });

    await rescheduleBooking(id, submission(second), administrator);

    const events = await readAudit(id);

    assert.equal(events.length, 1);
    assert.equal(events[0].action, 'BOOKING_RESCHEDULED');
  });

  test('records the trusted administrator identity', async () => {
    const { first, second } = await appointmentDates();
    const id = await createBooking({ day: first });

    await rescheduleBooking(id, submission(second), administrator);

    const [event] = await readAudit(id);

    assert.equal(event.actor_user_id, administrator.id);
    assert.equal(event.actor_role_snapshot, 'GARAGE_ADMIN');
  });

  test('records the original and resulting booking states', async () => {
    const { first, second } = await appointmentDates();

    const id = await createBooking({
      day: first,
      status: 'REASSIGNMENT_REQUIRED',
    });

    await rescheduleBooking(id, submission(second), administrator);

    const [event] = await readAudit(id);

    assert.equal(event.from_state, 'REASSIGNMENT_REQUIRED');
    assert.equal(event.to_state, 'CONFIRMED');
  });

  test('records the trimmed administrator reason', async () => {
    const { first, second } = await appointmentDates();
    const id = await createBooking({ day: first });

    await rescheduleBooking(
      id,
      submission(second, {
        reason: '  Customer requested a change.  ',
      }),
      administrator,
    );

    const [event] = await readAudit(id);

    assert.equal(event.reason, 'Customer requested a change.');
  });
});

describe('T-58.3 rescheduling authorisation', () => {
  for (const role of ['CUSTOMER', 'TECHNICIAN', 'TECH_ADMIN', 'SUPER_ADMIN']) {
    test(`denies rescheduling to ${role}`, async () => {
      const { first, second } = await appointmentDates();
      const id = await createBooking({ day: first });

      const original = await readBooking(id);

      await assert.rejects(
        rescheduleBooking(id, submission(second), {
          id: randomUUID(),
          role,
        }),
        ForbiddenError,
      );

      assert.deepEqual(await readBooking(id), original);
      assert.deepEqual(await readAudit(id), []);
    });
  }

  test('rejects an unauthenticated request', async () => {
    const { second } = await appointmentDates();

    await assert.rejects(
      rescheduleBooking(randomUUID(), submission(second), undefined),
      ForbiddenError,
    );
  });

  test('checks authorisation before validating submitted data', async () => {
    await assert.rejects(rescheduleBooking('invalid', {}, undefined), ForbiddenError);
  });
});

describe('T-58.3 rescheduling input validation', () => {
  const invalidInputs = [
    ['invalid calendar date', { day: '2027-02-30' }],
    ['missing appointment date', { day: undefined }],
    ['missing appointment time', { time: undefined }],
    ['non-hourly appointment', { time: '10:30' }],
    ['invalid appointment time', { time: '25:00' }],
    ['missing technician', { technicianId: undefined }],
    ['malformed technician identifier', { technicianId: 'invalid' }],
    ['missing reason', { reason: undefined }],
    ['blank reason', { reason: '   ' }],
    ['excessively long reason', { reason: 'A'.repeat(501) }],
  ];

  for (const [description, overrides] of invalidInputs) {
    test(`rejects ${description}`, async () => {
      const { first, second } = await appointmentDates();
      const id = await createBooking({ day: first });

      const original = await readBooking(id);

      await assert.rejects(
        rescheduleBooking(id, submission(second, overrides), administrator),
        ValidationError,
      );

      assert.deepEqual(await readBooking(id), original);
      assert.deepEqual(await readAudit(id), []);
    });
  }

  test('rejects a malformed booking identifier', async () => {
    const { second } = await appointmentDates();

    await assert.rejects(
      rescheduleBooking('invalid', submission(second), administrator),
      ValidationError,
    );
  });

  test('ignores forged booking and financial fields', async () => {
    const { first, second } = await appointmentDates();
    const id = await createBooking({ day: first });

    await rescheduleBooking(
      id,
      submission(second, {
        actorId: randomUUID(),
        role: 'SUPER_ADMIN',
        status: 'COMPLETED',
        balancePence: 0,
        startAt: '2000-01-01T00:00:00Z',
      }),
      administrator,
    );

    const updated = await readBooking(id);
    const [event] = await readAudit(id);

    assert.equal(updated.status, 'CONFIRMED');
    assert.equal(updated.day, second);
    assert.equal(updated.balance_pence, 5400);
    assert.equal(event.actor_user_id, administrator.id);
  });
});

describe('T-58.3 rescheduling business rules', () => {
  test('rejects a weekend appointment', async () => {
    const { first, saturday } = await appointmentDates();
    const id = await createBooking({ day: first });

    await assert.rejects(
      rescheduleBooking(id, submission(saturday), administrator),
      ValidationError,
    );

    assert.deepEqual(await readAudit(id), []);
  });

  test('rejects appointments before opening time', async () => {
    const { first, second } = await appointmentDates();
    const id = await createBooking({ day: first });

    await assert.rejects(
      rescheduleBooking(id, submission(second, { time: '08:00' }), administrator),
      ValidationError,
    );

    assert.deepEqual(await readAudit(id), []);
  });

  test('rejects appointments ending after closing time', async () => {
    const { first, second } = await appointmentDates();
    const id = await createBooking({ day: first });

    await assert.rejects(
      rescheduleBooking(id, submission(second, { time: '17:00' }), administrator),
      ValidationError,
    );

    assert.deepEqual(await readAudit(id), []);
  });

  test('rejects a missing booking', async () => {
    const { second } = await appointmentDates();

    await assert.rejects(
      rescheduleBooking(randomUUID(), submission(second), administrator),
      NotFoundError,
    );
  });

  test('rejects an unavailable technician without changing the booking', async () => {
    const { first, second } = await appointmentDates();
    const id = await createBooking({ day: first });

    await createBooking({
      day: second,
      time: '14:00',
      technician: technicianB,
      bay: 2,
      vehicle: vehicleB,
    });

    const original = await readBooking(id);

    await assert.rejects(rescheduleBooking(id, submission(second), administrator), ConflictError);

    assert.deepEqual(await readBooking(id), original);
    assert.deepEqual(await readAudit(id), []);
  });
});

describe('T-58.3 garage time-zone conversion', () => {
  test('converts winter GMT appointments correctly', async () => {
    const result = await resolveAppointmentStart('2027-01-12', '10:00', 'Europe/London');

    assert.equal(result, '2027-01-12T10:00:00.000Z');
  });

  test('converts summer BST appointments correctly', async () => {
    const result = await resolveAppointmentStart('2027-07-12', '10:00', 'Europe/London');

    assert.equal(result, '2027-07-12T09:00:00.000Z');
  });

  test('rejects a non-existent spring daylight-saving time', async () => {
    const result = await resolveAppointmentStart('2027-03-28', '01:00', 'Europe/London');

    assert.equal(result, null);
  });

  test('rejects an ambiguous autumn daylight-saving time', async () => {
    const result = await resolveAppointmentStart('2027-10-31', '01:00', 'Europe/London');

    assert.equal(result, null);
  });
});
