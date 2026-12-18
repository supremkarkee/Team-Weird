// T-23.1, US-BK-17, W-36
// CFG-11, CFG-13, CFG-14, CFG-15, BR-19, EC-26, EC-28
// PostgreSQL integration tests for booking settings management.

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

const { updateBookingSettings } = await import('../booking-settings-service.js');

const { ForbiddenError, ValidationError } = await import('../../../shared/errors.js');

// Temporary tables belong to one PostgreSQL connection.
pool.options.max = 1;
pool.options.idleTimeoutMillis = 0;

// Fictional authenticated garage administrator.
const admin = {
  id: randomUUID(),
  role: 'GARAGE_ADMIN',
};

// Existing booking configuration submitted as HTML form values.
const existingSettings = {
  depositPercent: '10',
  maxActiveBookings: '2',
  maxCheckoutHolds: '1',
  noShowGraceMinutes: '30',
};

// Fictional replacement configuration.
const updatedSettings = {
  depositPercent: '20',
  maxActiveBookings: '4',
  maxCheckoutHolds: '2',
  noShowGraceMinutes: '45',
};

// Prepare isolated PostgreSQL tables.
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

    CREATE TEMP TABLE service_type
      (LIKE public.service_type INCLUDING DEFAULTS
       INCLUDING CONSTRAINTS);

    ALTER TABLE pg_temp.service_type
      ADD PRIMARY KEY (id);

    ALTER TABLE pg_temp.service_type
      ADD CONSTRAINT service_type_name_uq UNIQUE (name);

    CREATE TEMP TABLE audit_event
      (LIKE public.audit_event INCLUDING ALL);
  `);
});

// Restore predictable fictional data before every test.
beforeEach(async () => {
  await pool.query(`
    TRUNCATE
      pg_temp.garage_config,
      pg_temp.service_type,
      pg_temp.audit_event;

    INSERT INTO pg_temp.garage_config (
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
  `);

  await addService('Basic Service', 6000, true);
});

// Remove temporary tables by closing the connection.
after(async () => {
  await pool.end();
});

// Create a fictional active or inactive garage service.
async function addService(name, pricePence, isActive) {
  await pool.query(
    `INSERT INTO pg_temp.service_type (
       id,
       name,
       description,
       duration_minutes,
       price_pence,
       is_active
     )
     VALUES ($1, $2, $3, 60, $4, $5)`,
    [randomUUID(), name, 'Fictional service for booking settings tests', pricePence, isActive],
  );
}

// Read the complete garage configuration directly from PostgreSQL.
async function configurationState() {
  const { rows } = await pool.query(`
    SELECT *
    FROM pg_temp.garage_config
    WHERE id = 1
  `);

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

// Set the initial deposit percentage for financial boundary tests.
async function setDeposit(percent) {
  const result = await pool.query(
    `UPDATE pg_temp.garage_config
     SET deposit_percent = $1
     WHERE id = 1`,
    [percent],
  );

  assert.equal(result.rowCount, 1);
}

// Verify that refused changes leave no database or audit changes.
async function assertUnchanged(previous) {
  const current = await configurationState();
  const events = await auditEvents();

  assert.deepEqual(current, previous);
  assert.equal(events.length, 0);
}

// Test 1: Update all four supported booking settings.
test('US-BK-17: administrator updates all booking settings', async () => {
  const changed = await updateBookingSettings(admin, updatedSettings, randomUUID());

  assert.equal(changed, true);

  const config = await configurationState();

  assert.equal(config.deposit_percent, 20);
  assert.equal(config.max_active_bookings, 4);
  assert.equal(config.max_checkout_holds, 2);
  assert.equal(config.no_show_grace_minutes, 45);
  assert.equal(config.updated_by, admin.id);
  assert.ok(config.updated_at);
});

// Test 2: Change the deposit percentage independently.
test('CFG-11: administrator updates the deposit percentage', async () => {
  const changed = await updateBookingSettings(
    admin,
    {
      ...existingSettings,
      depositPercent: '25',
    },
    randomUUID(),
  );

  assert.equal(changed, true);

  const config = await configurationState();

  assert.equal(config.deposit_percent, 25);
  assert.equal(config.max_active_bookings, 2);
  assert.equal(config.max_checkout_holds, 1);
  assert.equal(config.no_show_grace_minutes, 30);
});

// Test 3: Change the maximum active booking limit.
test('CFG-13: administrator updates the active booking limit', async () => {
  const changed = await updateBookingSettings(
    admin,
    {
      ...existingSettings,
      maxActiveBookings: '5',
    },
    randomUUID(),
  );

  assert.equal(changed, true);

  const config = await configurationState();

  assert.equal(config.max_active_bookings, 5);
  assert.equal(config.deposit_percent, 10);
  assert.equal(config.max_checkout_holds, 1);
  assert.equal(config.no_show_grace_minutes, 30);
});

// Test 4: Change the maximum checkout hold limit.
test('CFG-14: administrator updates the checkout hold limit', async () => {
  const changed = await updateBookingSettings(
    admin,
    {
      ...existingSettings,
      maxCheckoutHolds: '2',
    },
    randomUUID(),
  );

  assert.equal(changed, true);

  const config = await configurationState();

  assert.equal(config.max_checkout_holds, 2);
  assert.equal(config.max_active_bookings, 2);
  assert.equal(config.deposit_percent, 10);
  assert.equal(config.no_show_grace_minutes, 30);
});

// Test 5: Accept the minimum no-show grace period.
test('CFG-15: administrator sets the no-show grace period to zero', async () => {
  const changed = await updateBookingSettings(
    admin,
    {
      ...existingSettings,
      noShowGraceMinutes: '0',
    },
    randomUUID(),
  );

  assert.equal(changed, true);

  const config = await configurationState();

  assert.equal(config.no_show_grace_minutes, 0);
  assert.equal(config.deposit_percent, 10);
  assert.equal(config.max_active_bookings, 2);
  assert.equal(config.max_checkout_holds, 1);
});

// Test 6: Verify administrator identity and complete audit details.
test('Configuration changes record the administrator and request ID', async () => {
  const requestId = randomUUID();

  await updateBookingSettings(admin, updatedSettings, requestId);

  const events = await auditEvents();

  assert.equal(events.length, 1);

  const event = events[0];

  assert.equal(event.action, 'CONFIG_CHANGED');
  assert.equal(event.entity_type, 'GARAGE_CONFIG');
  assert.equal(event.actor_type, 'USER');
  assert.equal(event.actor_user_id, admin.id);
  assert.equal(event.actor_role_snapshot, 'GARAGE_ADMIN');
  assert.equal(event.request_id, requestId);

  assert.deepEqual(event.details, {
    depositPercent: {
      from: 10,
      to: 20,
    },
    maxActiveBookings: {
      from: 2,
      to: 4,
    },
    maxCheckoutHolds: {
      from: 1,
      to: 2,
    },
    noShowGraceMinutes: {
      from: 30,
      to: 45,
    },
  });
});

// Test 7: Unchanged fields must not appear in audit details.
test('Audit details include only changed booking settings', async () => {
  await updateBookingSettings(
    admin,
    {
      ...existingSettings,
      maxActiveBookings: '3',
    },
    randomUUID(),
  );

  const events = await auditEvents();

  assert.equal(events.length, 1);

  assert.deepEqual(events[0].details, {
    maxActiveBookings: {
      from: 2,
      to: 3,
    },
  });
});

// Test 8: Repeated submissions must not produce duplicate changes.
test('Repeated booking settings produce no duplicate audit event', async () => {
  const first = await updateBookingSettings(admin, updatedSettings, randomUUID());

  assert.equal(first, true);

  const previous = await configurationState();

  const second = await updateBookingSettings(admin, updatedSettings, randomUUID());

  assert.equal(second, false);

  const current = await configurationState();
  const events = await auditEvents();

  assert.deepEqual(current, previous);
  assert.equal(events.length, 1);
});

// Test 9: A 4p service at 10% would produce a zero deposit.
test('EC-26: reject a deposit change producing a zero deposit', async () => {
  await setDeposit(25);

  await addService('Low Price Service', 4, true);

  const previous = await configurationState();

  await assert.rejects(
    () =>
      updateBookingSettings(
        admin,
        {
          ...updatedSettings,
          depositPercent: '10',
        },
        randomUUID(),
      ),
    (error) => {
      assert.ok(error instanceof ValidationError);
      assert.equal(error.status, 400);
      assert.ok(error.fields.depositPercent);
      return true;
    },
  );

  await assertUnchanged(previous);
});

// Test 10: A 50p service at 99% leaves a zero balance after rounding.
test('EC-26: reject a deposit change producing a zero balance', async () => {
  await addService('Balance Boundary Service', 50, true);

  const previous = await configurationState();

  await assert.rejects(
    () =>
      updateBookingSettings(
        admin,
        {
          ...existingSettings,
          depositPercent: '99',
        },
        randomUUID(),
      ),
    (error) => {
      assert.ok(error instanceof ValidationError);
      assert.equal(error.status, 400);
      assert.ok(error.fields.depositPercent);
      return true;
    },
  );

  await assertUnchanged(previous);
});

// Test 11: Half-up rounding must allow a chargeable 1p deposit.
test('BR-19: accept a 5p active service at a 10 percent deposit', async () => {
  await setDeposit(20);

  await addService('Rounding Boundary Service', 5, true);

  const changed = await updateBookingSettings(admin, existingSettings, randomUUID());

  assert.equal(changed, true);

  const config = await configurationState();
  const events = await auditEvents();

  assert.equal(config.deposit_percent, 10);
  assert.equal(events.length, 1);

  assert.deepEqual(events[0].details, {
    depositPercent: {
      from: 20,
      to: 10,
    },
  });
});

// Test 12: Inactive services must not block deposit changes.
test('Inactive services are excluded from deposit validation', async () => {
  await setDeposit(25);

  await addService('Inactive Low Price Service', 4, false);

  const changed = await updateBookingSettings(admin, existingSettings, randomUUID());

  assert.equal(changed, true);

  const config = await configurationState();
  const events = await auditEvents();

  assert.equal(config.deposit_percent, 10);
  assert.equal(events.length, 1);
});

// Test 13: Technicians must not change booking settings.
test('US-BK-17: technicians cannot update booking settings', async () => {
  const technician = {
    id: randomUUID(),
    role: 'TECHNICIAN',
  };

  const previous = await configurationState();

  await assert.rejects(
    () => updateBookingSettings(technician, updatedSettings, randomUUID()),
    ForbiddenError,
  );

  await assertUnchanged(previous);
});

// Test 14: Unauthenticated users must not change booking settings.
test('Unauthenticated users cannot update booking settings', async () => {
  const previous = await configurationState();

  await assert.rejects(
    () => updateBookingSettings(null, updatedSettings, randomUUID()),
    ForbiddenError,
  );

  await assertUnchanged(previous);
});

// Test 15: An administrator role without an identity is insufficient.
test('An administrator without a user ID cannot update settings', async () => {
  const previous = await configurationState();

  await assert.rejects(
    () =>
      updateBookingSettings(
        {
          role: 'GARAGE_ADMIN',
        },
        updatedSettings,
        randomUUID(),
      ),
    ForbiddenError,
  );

  await assertUnchanged(previous);
});

// Test 16: Invalid input must not result in partial updates.
test('Invalid booking limits prevent all configuration changes', async () => {
  const previous = await configurationState();

  await assert.rejects(
    () =>
      updateBookingSettings(
        admin,
        {
          ...updatedSettings,
          maxActiveBookings: '0',
          maxCheckoutHolds: '-1',
        },
        randomUUID(),
      ),
    (error) => {
      assert.ok(error instanceof ValidationError);
      assert.equal(error.status, 400);
      assert.ok(error.fields.maxActiveBookings);
      assert.ok(error.fields.maxCheckoutHolds);
      return true;
    },
  );

  await assertUnchanged(previous);
});

// Test 17: Submitted identity and unrelated fields must be ignored.
test('NFR-SEC-02: submitted fields cannot override identity or other settings', async () => {
  const forgedId = randomUUID();
  const previous = await configurationState();

  const changed = await updateBookingSettings(
    admin,
    {
      ...existingSettings,
      maxActiveBookings: '3',
      updatedBy: forgedId,
      updated_by: forgedId,
      actorUserId: forgedId,
      role: 'SUPER_ADMIN',
      openingTime: '01:00',
      closingTime: '23:00',
      horizonDays: '999',
      selfCancelMinutes: '0',
      timeZone: 'UTC',
    },
    randomUUID(),
  );

  assert.equal(changed, true);

  const current = await configurationState();
  const events = await auditEvents();

  assert.equal(current.max_active_bookings, 3);
  assert.equal(current.updated_by, admin.id);

  assert.equal(current.opening_time, previous.opening_time);
  assert.equal(current.closing_time, previous.closing_time);
  assert.equal(current.horizon_days, previous.horizon_days);
  assert.equal(current.self_cancel_minutes, previous.self_cancel_minutes);
  assert.equal(current.time_zone, previous.time_zone);

  assert.equal(events.length, 1);
  assert.equal(events[0].actor_user_id, admin.id);
  assert.equal(events[0].actor_role_snapshot, 'GARAGE_ADMIN');

  assert.deepEqual(events[0].details, {
    maxActiveBookings: {
      from: 2,
      to: 3,
    },
  });
});

// Test 18: A failed audit insert must roll back the complete update.
test('Audit failure rolls back all booking settings changes', async () => {
  const previous = await configurationState();

  // Deliberately refuse audit inserts in the temporary table only.
  await pool.query(`
    ALTER TABLE pg_temp.audit_event
    ADD CONSTRAINT fail_audit CHECK (false)
  `);

  try {
    await assert.rejects(
      () => updateBookingSettings(admin, updatedSettings, randomUUID()),
      (error) => {
        assert.equal(error.code, '23514');
        assert.equal(error.constraint, 'fail_audit');
        return true;
      },
    );

    await assertUnchanged(previous);
  } finally {
    await pool.query(`
      ALTER TABLE pg_temp.audit_event
      DROP CONSTRAINT IF EXISTS fail_audit
    `);
  }
});
