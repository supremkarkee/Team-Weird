// T-58.3, US-BK-12, BR-35, BR-44, BR-47, W-32, #96
// Verify technician reassignment through the Operations service.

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

const own = await createOwnSchema('t58_reassignment', TABLES);

const { pool } = await import('../../../shared/db.js');

const { reassignBooking } = await import('../reassignment-service.js');

const { ConflictError, ForbiddenError, NotFoundError, ValidationError } =
  await import('../../../shared/errors.js');

const administrator = {
  id: randomUUID(),
  role: 'GARAGE_ADMIN',
};

const technicianA = randomUUID();
const technicianB = randomUUID();
const customerId = randomUUID();
const vehicleId = randomUUID();
const serviceId = randomUUID();

const validInput = {
  technicianId: technicianB,
  reason: 'Original technician is unavailable.',
};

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
       ($1, 't58-admin@test.invalid', 'GARAGE_ADMIN', 'ACTIVE'),
       ($2, 't58-tech1@test.invalid', 'TECHNICIAN', 'ACTIVE'),
       ($3, 't58-tech2@test.invalid', 'TECHNICIAN', 'ACTIVE')`,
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
       $1, 't58-customer@test.invalid', 'CUSTOMER', 'ACTIVE', now()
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
       id, owner_id, registration_number, make,
       model, manufacture_year, fuel_type
     )
     VALUES (
       $1, $2, 'T58 ADM', 'Ford', 'Focus', 2020, 'PETROL'
     )`,
    [vehicleId, customerId],
  );
});

async function createBooking({
  status = 'CONFIRMED',
  technician = technicianA,
  bay = 1,
  minutesFromNow = 1440,
  car = vehicleId,
} = {}) {
  const startResult = await pool.query(
    `SELECT date_trunc('minute', now())
       + make_interval(mins => $1::int) AS start_time`,
    [minutesFromNow],
  );

  const start = startResult.rows[0].start_time;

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
       60, 6000, 600, 5400, 'T58 ADM',
       ($4::timestamptz AT TIME ZONE 'Europe/London')::date,
       $4, $4 + interval '60 minutes',
       $5, $6, $7, 'DEPOSIT_PAID', now()
     )
     RETURNING id`,
    [customerId, car, serviceId, start, bay, technician, status],
  );

  return rows[0].id;
}

async function readBooking(id) {
  const { rows } = await pool.query(
    `SELECT technician_id, status, bay_number,
            start_at, end_at, service_name_snapshot,
            price_pence_snapshot, deposit_pence,
            balance_pence, customer_id, vehicle_id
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
       AND action = 'BOOKING_REASSIGNED'
     ORDER BY occurred_at`,
    [id],
  );

  return rows;
}

describe('T-58.3 successful technician reassignment', () => {
  test('reassigns a confirmed booking to another technician', async () => {
    const id = await createBooking();

    await reassignBooking(id, validInput, administrator);

    const booking = await readBooking(id);

    assert.equal(booking.technician_id, technicianB);
    assert.equal(booking.status, 'CONFIRMED');
  });

  test('restores a flagged booking to confirmed status', async () => {
    const id = await createBooking({
      status: 'REASSIGNMENT_REQUIRED',
    });

    await reassignBooking(id, validInput, administrator);

    const booking = await readBooking(id);

    assert.equal(booking.technician_id, technicianB);
    assert.equal(booking.status, 'CONFIRMED');
  });

  test('preserves appointment start and end times', async () => {
    const id = await createBooking();
    const original = await readBooking(id);

    await reassignBooking(id, validInput, administrator);

    const updated = await readBooking(id);

    assert.deepEqual(updated.start_at, original.start_at);
    assert.deepEqual(updated.end_at, original.end_at);
  });

  test('preserves the existing bay allocation', async () => {
    const id = await createBooking();
    const original = await readBooking(id);

    await reassignBooking(id, validInput, administrator);

    const updated = await readBooking(id);

    assert.equal(updated.bay_number, original.bay_number);
  });

  test('preserves financial and service information', async () => {
    const id = await createBooking();
    const original = await readBooking(id);

    await reassignBooking(id, validInput, administrator);

    const updated = await readBooking(id);

    assert.equal(updated.service_name_snapshot, original.service_name_snapshot);

    assert.equal(updated.price_pence_snapshot, original.price_pence_snapshot);

    assert.equal(updated.deposit_pence, original.deposit_pence);
    assert.equal(updated.balance_pence, original.balance_pence);
  });

  test('preserves customer and vehicle ownership', async () => {
    const id = await createBooking();

    await reassignBooking(id, validInput, administrator);

    const updated = await readBooking(id);

    assert.equal(updated.customer_id, customerId);
    assert.equal(updated.vehicle_id, vehicleId);
  });

  test('accepts uppercase UUID representations', async () => {
    const id = await createBooking();

    await reassignBooking(
      id.toUpperCase(),
      {
        ...validInput,
        technicianId: technicianB.toUpperCase(),
      },
      administrator,
    );

    assert.equal((await readBooking(id)).technician_id, technicianB);
  });
});

describe('T-58.3 reassignment audit recording', () => {
  test('records exactly one reassignment audit event', async () => {
    const id = await createBooking();

    await reassignBooking(id, validInput, administrator);

    const events = await readAudit(id);

    assert.equal(events.length, 1);
    assert.equal(events[0].action, 'BOOKING_REASSIGNED');
  });

  test('records the authenticated administrator identity', async () => {
    const id = await createBooking();

    await reassignBooking(id, validInput, administrator);

    const [event] = await readAudit(id);

    assert.equal(event.actor_user_id, administrator.id);
    assert.equal(event.actor_role_snapshot, 'GARAGE_ADMIN');
  });

  test('records the administrator reason', async () => {
    const id = await createBooking();

    await reassignBooking(id, validInput, administrator);

    const [event] = await readAudit(id);

    assert.equal(event.reason, validInput.reason);
  });

  test('trims whitespace before recording the reason', async () => {
    const id = await createBooking();

    await reassignBooking(
      id,
      {
        ...validInput,
        reason: '  Technician unavailable.  ',
      },
      administrator,
    );

    const [event] = await readAudit(id);

    assert.equal(event.reason, 'Technician unavailable.');
  });

  test('records the original and resulting booking states', async () => {
    const id = await createBooking({
      status: 'REASSIGNMENT_REQUIRED',
    });

    await reassignBooking(id, validInput, administrator);

    const [event] = await readAudit(id);

    assert.equal(event.from_state, 'REASSIGNMENT_REQUIRED');
    assert.equal(event.to_state, 'CONFIRMED');
  });
});

describe('T-58.3 reassignment authorisation', () => {
  for (const role of ['CUSTOMER', 'TECHNICIAN', 'TECH_ADMIN', 'SUPER_ADMIN']) {
    test(`denies reassignment to ${role}`, async () => {
      const id = await createBooking();

      await assert.rejects(
        reassignBooking(id, validInput, {
          id: randomUUID(),
          role,
        }),
        ForbiddenError,
      );

      assert.equal((await readBooking(id)).technician_id, technicianA);

      assert.deepEqual(await readAudit(id), []);
    });
  }

  test('rejects an unauthenticated reassignment', async () => {
    const id = await createBooking();

    await assert.rejects(reassignBooking(id, validInput, undefined), ForbiddenError);

    assert.deepEqual(await readAudit(id), []);
  });

  test('rejects a malformed administrator identity', async () => {
    const id = await createBooking();

    await assert.rejects(
      reassignBooking(id, validInput, {
        id: 'invalid',
        role: 'GARAGE_ADMIN',
      }),
      ForbiddenError,
    );
  });

  test('checks authorisation before input validation', async () => {
    await assert.rejects(reassignBooking('invalid', {}, undefined), ForbiddenError);
  });
});

describe('T-58.3 reassignment input protection', () => {
  test('rejects a malformed booking identifier', async () => {
    await assert.rejects(reassignBooking('invalid', validInput, administrator), ValidationError);
  });

  test('rejects a missing technician identifier', async () => {
    const id = await createBooking();

    await assert.rejects(
      reassignBooking(id, { reason: 'Technician unavailable.' }, administrator),
      ValidationError,
    );
  });

  test('rejects a malformed technician identifier', async () => {
    const id = await createBooking();

    await assert.rejects(
      reassignBooking(id, { ...validInput, technicianId: 'invalid' }, administrator),
      ValidationError,
    );
  });

  test('rejects a missing administrator reason', async () => {
    const id = await createBooking();

    await assert.rejects(
      reassignBooking(id, { technicianId: technicianB }, administrator),
      ValidationError,
    );
  });

  test('rejects a whitespace-only reason', async () => {
    const id = await createBooking();

    await assert.rejects(
      reassignBooking(id, { ...validInput, reason: '   ' }, administrator),
      ValidationError,
    );
  });

  test('rejects a reason exceeding 500 characters', async () => {
    const id = await createBooking();

    await assert.rejects(
      reassignBooking(id, { ...validInput, reason: 'A'.repeat(501) }, administrator),
      ValidationError,
    );
  });

  test('ignores forged identity and booking fields', async () => {
    const id = await createBooking();

    await reassignBooking(
      id,
      {
        ...validInput,
        actorId: randomUUID(),
        role: 'SUPER_ADMIN',
        status: 'COMPLETED',
        bayNumber: 99,
        balancePence: 0,
      },
      administrator,
    );

    const updated = await readBooking(id);
    const [event] = await readAudit(id);

    assert.equal(updated.status, 'CONFIRMED');
    assert.equal(updated.bay_number, 1);
    assert.equal(updated.balance_pence, 5400);
    assert.equal(event.actor_user_id, administrator.id);
  });
});

describe('T-58.3 reassignment conflict handling', () => {
  test('rejects a booking that does not exist', async () => {
    await assert.rejects(reassignBooking(randomUUID(), validInput, administrator), NotFoundError);
  });

  test('rejects a technician who does not exist', async () => {
    const id = await createBooking();

    await assert.rejects(
      reassignBooking(id, { ...validInput, technicianId: randomUUID() }, administrator),
      ConflictError,
    );

    assert.deepEqual(await readAudit(id), []);
  });

  test('rejects reassignment after the appointment starts', async () => {
    const id = await createBooking({
      minutesFromNow: -30,
    });

    await assert.rejects(reassignBooking(id, validInput, administrator), ConflictError);

    assert.equal((await readBooking(id)).technician_id, technicianA);

    assert.deepEqual(await readAudit(id), []);
  });

  test('rejects an overlapping technician booking', async () => {
    const id = await createBooking();

    await createBooking({
      technician: technicianB,
      bay: 2,
      car: randomUUID(),
    });

    await assert.rejects(reassignBooking(id, validInput, administrator), ConflictError);

    assert.equal((await readBooking(id)).technician_id, technicianA);

    assert.deepEqual(await readAudit(id), []);
  });
});
