// T-23.1, US-BK-17, CFG-08
// PostgreSQL integration tests for garage bay management.

import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { after, before, beforeEach, test } from 'node:test';

// Prevent execution outside the dedicated test database.
const url = new URL(process.env.DATABASE_URL);

assert.equal(url.pathname, '/garage_test', 'Run against garage_test only');

// Restrict database operations to temporary PostgreSQL tables.
url.searchParams.set('options', '-c search_path=pg_temp');

process.env.DATABASE_URL = url.toString();

const { pool } = await import('../../../shared/db.js');

const { retireBay, reactivateBay, listManagedBays } = await import('../bay-service.js');

// Temporary tables belong to one PostgreSQL connection.
pool.options.max = 1;
pool.options.idleTimeoutMillis = 0;

// Fictional authenticated garage administrator.
const admin = {
  id: randomUUID(),
  role: 'GARAGE_ADMIN',
};

const form = {
  bayNumber: '2',
};

// Prepare isolated database tables.
before(async () => {
  const { rows } = await pool.query(`
    SELECT
      current_database() AS name,
      current_setting('search_path') AS path
  `);

  assert.deepEqual(rows[0], {
    name: 'garage_test',
    path: 'pg_temp',
  });

  await pool.query(`
        CREATE TEMP TABLE garage_config
      (LIKE public.garage_config INCLUDING ALL);

    CREATE TEMP TABLE calendar_day
      (LIKE public.calendar_day INCLUDING ALL);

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
      'MON-SUN',
      '09:00',
      '17:00',
      60,
      10,
      120,
      2,
      1,
      30
    );

    CREATE TEMP TABLE bay
      (LIKE public.bay INCLUDING ALL);

    CREATE TEMP TABLE audit_event
      (LIKE public.audit_event INCLUDING ALL);

    CREATE TEMP TABLE booking AS
      SELECT
        bay_number,
        status,
        end_at,
        expires_at
      FROM public.booking
      WITH NO DATA;
  `);
});

// Restore four active physical bays before each test.
beforeEach(async () => {
  await pool.query(`
    TRUNCATE
      pg_temp.calendar_day,
      pg_temp.bay,
      pg_temp.booking,
      pg_temp.audit_event;

    INSERT INTO pg_temp.bay (bay_number)
    VALUES (1), (2), (3), (4);
  `);
});

// Closing the connection removes the temporary tables.
after(async () => {
  await pool.end();
});

// Retrieve the stored state of a physical bay.
async function state(bayNumber = 2) {
  const { rows } = await pool.query(
    `SELECT
       bay_number,
       is_active,
       deactivated_at IS NOT NULL AS timestamp_recorded
     FROM pg_temp.bay
     WHERE bay_number = $1`,
    [bayNumber],
  );

  assert.equal(rows.length, 1);

  return rows[0];
}

// Retrieve recorded audit events.
async function auditEvents() {
  const { rows } = await pool.query(`
    SELECT
      action,
      entity_type,
      actor_type,
      actor_user_id,
      actor_role_snapshot,
      request_id,
      details
    FROM pg_temp.audit_event
    ORDER BY occurred_at
  `);

  return rows;
}

// Verify that a bay is active and has no retirement timestamp.
async function expectActive() {
  assert.deepEqual(await state(), {
    bay_number: 2,
    is_active: true,
    timestamp_recorded: false,
  });
}

// Verify that a retired bay remains in the database.
async function expectRetired() {
  assert.deepEqual(await state(), {
    bay_number: 2,
    is_active: false,
    timestamp_recorded: true,
  });
}

// Create a fictional booking using the database clock.
async function booking(status, holdMinutes = 15, bayNumber = 2, endMinutes = 120) {
  await pool.query(
    `INSERT INTO pg_temp.booking (
       bay_number,
       status,
       end_at,
       expires_at
     )
     VALUES (
       $1,
       $2,
       now() + ($3::int * interval '1 minute'),
       now() + ($4::int * interval '1 minute')
     )`,
    [bayNumber, status, endMinutes, holdMinutes],
  );
}

// Test 1: Successful retirement and audit integrity.
test('CFG-08: retire a bay and audit the authenticated administrator', async () => {
  const requestId = randomUUID();

  const result = await retireBay(admin, form, requestId);

  assert.equal(result, true);

  await expectRetired();

  const events = await auditEvents();

  assert.equal(events.length, 1);
  assert.equal(events[0].action, 'BAY_RETIRED');
  assert.equal(events[0].entity_type, 'BAY');
  assert.equal(events[0].actor_type, 'USER');
  assert.equal(events[0].actor_user_id, admin.id);
  assert.equal(events[0].actor_role_snapshot, 'GARAGE_ADMIN');
  assert.equal(events[0].request_id, requestId);
  assert.equal(events[0].details.bayNumber, 2);

  assert.deepEqual(events[0].details.isActive, {
    from: true,
    to: false,
  });
});

// Test 2: Successful reactivation.
test('CFG-08: reactivate a retired bay and clear its retirement timestamp', async () => {
  await retireBay(admin, form, randomUUID());

  const requestId = randomUUID();

  const result = await reactivateBay(admin, form, requestId);

  assert.equal(result, true);

  await expectActive();

  const events = await auditEvents();

  assert.equal(events.length, 2);

  const event = events.find((item) => item.action === 'BAY_REACTIVATED');

  assert.ok(event);
  assert.equal(event.entity_type, 'BAY');
  assert.equal(event.actor_user_id, admin.id);
  assert.equal(event.request_id, requestId);
  assert.equal(event.details.bayNumber, 2);

  assert.deepEqual(event.details.isActive, {
    from: false,
    to: true,
  });
});

// Test 3: Duplicate retirement prevention.
test('Repeated retirement creates no duplicate audit event', async () => {
  await retireBay(admin, form, randomUUID());

  const result = await retireBay(admin, form, randomUUID());

  assert.equal(result, false);

  await expectRetired();

  assert.equal((await auditEvents()).length, 1);
});

// Test 4: Duplicate reactivation prevention.
test('Reactivating an active bay creates no audit event', async () => {
  const result = await reactivateBay(admin, form, randomUUID());

  assert.equal(result, false);

  await expectActive();

  assert.equal((await auditEvents()).length, 0);
});

// Test 5: Authorisation for bay management.
test('US-BK-17: only garage administrators can manage bays', async () => {
  const technician = {
    id: randomUUID(),
    role: 'TECHNICIAN',
  };

  await assert.rejects(listManagedBays(technician), { status: 403 });

  for (const action of [retireBay, reactivateBay]) {
    await assert.rejects(action(technician, form, randomUUID()), { status: 403 });
  }

  await expectActive();

  assert.equal((await auditEvents()).length, 0);
});

// Test 6: Reject malformed bay numbers.
test('Invalid and missing bay numbers are rejected', async () => {
  const invalidNumbers = [
    undefined,
    null,
    '',
    '0',
    '-1',
    '1.5',
    'abc',
    '02',
    '2147483648',
    true,
    ['2'],
  ];

  for (const bayNumber of invalidNumbers) {
    await assert.rejects(retireBay(admin, { bayNumber }, randomUUID()), { status: 400 });
  }

  await expectActive();

  assert.equal((await auditEvents()).length, 0);
});

// Test 7: Reject physical bays that do not exist.
test('A nonexistent bay cannot be retired or reactivated', async () => {
  for (const action of [retireBay, reactivateBay]) {
    await assert.rejects(action(admin, { bayNumber: '99' }, randomUUID()), { status: 404 });
  }

  assert.equal((await auditEvents()).length, 0);

  const bays = await listManagedBays(admin);

  assert.equal(bays.length, 4);
});

// Tests 8, 9 and 10: Protect active booking allocations.
for (const status of ['CONFIRMED', 'REASSIGNMENT_REQUIRED', 'PENDING_PAYMENT']) {
  test('BR-31: refuse bay retirement for an active ' + status + ' booking', async () => {
    await booking(status);

    await assert.rejects(retireBay(admin, form, randomUUID()), { status: 409 });

    await expectActive();

    assert.equal((await auditEvents()).length, 0);
  });
}

// Test 11: Expired payment holds must not consume capacity.
test('BR-04: expired payment holds do not prevent bay retirement', async () => {
  await booking('PENDING_PAYMENT', -15);

  const result = await retireBay(admin, form, randomUUID());

  assert.equal(result, true);

  await expectRetired();

  assert.equal((await auditEvents()).length, 1);
});

// Test 12: Other physical bays remain independent.
test('BR-31: bookings allocated to another bay do not block retirement', async () => {
  await booking('CONFIRMED', 15, 3);

  const result = await retireBay(admin, form, randomUUID());

  assert.equal(result, true);

  await expectRetired();

  assert.equal((await state(3)).is_active, true);

  const bays = await listManagedBays(admin);

  assert.deepEqual(
    bays.map((bay) => bay.bayNumber),
    [1, 2, 3, 4],
  );

  assert.deepEqual(
    bays.filter((bay) => bay.isActive).map((bay) => bay.bayNumber),
    [1, 3, 4],
  );
});

// Test 13: Historical bookings retain their allocation.
test('BR-31: a finished booking does not prevent bay retirement', async () => {
  await booking('CONFIRMED', 15, 2, -60);

  const result = await retireBay(admin, form, randomUUID());

  assert.equal(result, true);

  await expectRetired();

  const { rows } = await pool.query(`
    SELECT bay_number
    FROM pg_temp.booking
  `);

  assert.equal(rows.length, 1);
  assert.equal(rows[0].bay_number, 2);
});

// Test 14: Atomic transaction rollback.
test('Audit insertion failure rolls back bay retirement', async () => {
  await pool.query(`
    ALTER TABLE pg_temp.audit_event
    ADD CONSTRAINT reject_bay_audit
    CHECK (false) NOT VALID
  `);

  try {
    await assert.rejects(retireBay(admin, form, randomUUID()), {
      code: '23514',
      constraint: 'reject_bay_audit',
    });

    await expectActive();

    assert.equal((await auditEvents()).length, 0);
  } finally {
    await pool.query(`
      ALTER TABLE pg_temp.audit_event
      DROP CONSTRAINT reject_bay_audit
    `);
  }
});
