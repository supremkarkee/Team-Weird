// T-23.1, US-BK-17, BR-19, BR-30, EC-26, EC-29
// PostgreSQL integration tests for garage service management.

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

const { createService, updateService, deactivateService, reactivateService, listManagedServices } =
  await import('../service-type-service.js');

// Temporary tables belong to one PostgreSQL connection.
pool.options.max = 1;
pool.options.idleTimeoutMillis = 0;

// Fictional authenticated garage administrator.
const admin = {
  id: randomUUID(),
  role: 'GARAGE_ADMIN',
};

// Fictional existing garage service.
const serviceId = randomUUID();

const existingService = {
  serviceId,
  name: 'Basic Service',
  description: 'Routine vehicle maintenance',
  durationMinutes: '60',
  price: '60.00',
};

// Fictional new service used by creation tests.
const newService = {
  name: 'Advanced Service',
  description: 'Extended vehicle maintenance',
  durationMinutes: '120',
  price: '125.50',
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

    CREATE TEMP TABLE service_type
      (LIKE public.service_type INCLUDING DEFAULTS
       INCLUDING CONSTRAINTS);

    ALTER TABLE pg_temp.service_type
      ADD PRIMARY KEY (id);

    ALTER TABLE pg_temp.service_type
      ADD CONSTRAINT service_type_name_uq UNIQUE (name);

    CREATE TEMP TABLE audit_event
      (LIKE public.audit_event INCLUDING ALL);

    CREATE TEMP TABLE booking AS
      SELECT
        service_type_id,
        service_name_snapshot,
        duration_minutes_snapshot,
        price_pence_snapshot
      FROM public.booking
      WITH NO DATA;
  `);
});

// Restore predictable fictional data before every test.
beforeEach(async () => {
  await pool.query(`
    TRUNCATE
      pg_temp.garage_config,
      pg_temp.service_type,
      pg_temp.audit_event,
      pg_temp.booking;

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

  await pool.query(
    `INSERT INTO pg_temp.service_type (
       id,
       name,
       description,
       duration_minutes,
       price_pence,
       is_active
     )
     VALUES ($1, $2, $3, 60, 6000, true)`,
    [serviceId, existingService.name, existingService.description],
  );
});

// Remove temporary tables by closing the connection.
after(async () => {
  await pool.end();
});

// Read a service directly from PostgreSQL.
async function serviceState(id = serviceId) {
  const { rows } = await pool.query(
    `SELECT
       id,
       name,
       description,
       duration_minutes,
       price_pence,
       is_active
     FROM pg_temp.service_type
     WHERE id = $1`,
    [id],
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
      entity_id,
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

// Count existing service records.
async function serviceCount() {
  const { rows } = await pool.query(`
    SELECT COUNT(*)::int AS total
    FROM pg_temp.service_type
  `);

  return rows[0].total;
}

// Change the temporary garage deposit percentage.
async function setDeposit(percent) {
  await pool.query(
    `UPDATE pg_temp.garage_config
     SET deposit_percent = $1
     WHERE id = 1`,
    [percent],
  );
}

// Prepare a previously deactivated service.
async function prepareInactiveService(pricePence = 6000) {
  await pool.query(
    `UPDATE pg_temp.service_type
     SET is_active = false,
         price_pence = $2
     WHERE id = $1`,
    [serviceId, pricePence],
  );
}

// Verify that the original service remains unchanged.
async function expectOriginalService() {
  assert.deepEqual(await serviceState(), {
    id: serviceId,
    name: 'Basic Service',
    description: 'Routine vehicle maintenance',
    duration_minutes: 60,
    price_pence: 6000,
    is_active: true,
  });
}

// Test 1: Successful service creation.
test('US-BK-17: create a service and audit the administrator', async () => {
  const requestId = randomUUID();

  const id = await createService(admin, newService, requestId);

  assert.ok(id);

  const service = await serviceState(id);

  assert.equal(service.name, 'Advanced Service');
  assert.equal(service.description, 'Extended vehicle maintenance');
  assert.equal(service.duration_minutes, 120);
  assert.equal(service.price_pence, 12550);
  assert.equal(service.is_active, true);

  assert.equal(await serviceCount(), 2);

  const events = await auditEvents();

  assert.equal(events.length, 1);
  assert.equal(events[0].action, 'SERVICE_CREATED');
  assert.equal(events[0].entity_type, 'SERVICE_TYPE');
  assert.equal(events[0].entity_id, id);
  assert.equal(events[0].actor_type, 'USER');
  assert.equal(events[0].actor_user_id, admin.id);
  assert.equal(events[0].actor_role_snapshot, 'GARAGE_ADMIN');
  assert.equal(events[0].request_id, requestId);

  assert.deepEqual(events[0].details.pricePence, {
    from: null,
    to: 12550,
  });
});

// Test 2: Successful service editing.
test('US-BK-17: update service price, duration and description', async () => {
  const result = await updateService(
    admin,
    {
      ...existingService,
      name: 'Premium Service',
      description: 'Extended maintenance package',
      durationMinutes: '180',
      price: '180.00',
    },
    randomUUID(),
  );

  assert.equal(result, true);

  const service = await serviceState();

  assert.equal(service.name, 'Premium Service');
  assert.equal(service.description, 'Extended maintenance package');
  assert.equal(service.duration_minutes, 180);
  assert.equal(service.price_pence, 18000);

  const events = await auditEvents();

  assert.equal(events.length, 1);
  assert.equal(events[0].action, 'SERVICE_CHANGED');
  assert.equal(events[0].entity_id, serviceId);

  assert.deepEqual(events[0].details.pricePence, {
    from: 6000,
    to: 18000,
  });

  assert.deepEqual(events[0].details.durationMinutes, {
    from: 60,
    to: 180,
  });

  assert.equal(events[0].details.nameChanged, true);
  assert.equal(events[0].details.descriptionChanged, true);
});

// Test 3: Duplicate service prevention.
test('Duplicate service names are rejected without creating an audit event', async () => {
  await assert.rejects(
    createService(
      admin,
      {
        ...newService,
        name: existingService.name,
      },
      randomUUID(),
    ),
    (error) => {
      assert.equal(error.status, 400);
      assert.ok(error.fields.name);

      return true;
    },
  );

  assert.equal(await serviceCount(), 1);

  await expectOriginalService();

  assert.equal((await auditEvents()).length, 0);
});

// Test 4: Unchanged submissions.
test('Unchanged service details produce no additional audit event', async () => {
  const result = await updateService(admin, existingService, randomUUID());

  assert.equal(result, false);

  await expectOriginalService();

  assert.equal((await auditEvents()).length, 0);
});

// Test 5: Service deactivation.
test('Deactivating a service preserves its database record', async () => {
  const result = await deactivateService(admin, { serviceId }, randomUUID());

  assert.equal(result, true);

  const service = await serviceState();

  assert.equal(service.is_active, false);
  assert.equal(service.price_pence, 6000);
  assert.equal(service.duration_minutes, 60);

  assert.equal(await serviceCount(), 1);

  const events = await auditEvents();

  assert.equal(events.length, 1);
  assert.equal(events[0].action, 'SERVICE_CHANGED');

  assert.deepEqual(events[0].details.isActive, {
    from: true,
    to: false,
  });
});

// Test 6: Service reactivation.
test('EC-29: reactivate a service with a chargeable deposit', async () => {
  await prepareInactiveService();

  const result = await reactivateService(admin, { serviceId }, randomUUID());

  assert.equal(result, true);

  await expectOriginalService();

  const events = await auditEvents();

  assert.equal(events.length, 1);

  assert.deepEqual(events[0].details.isActive, {
    from: false,
    to: true,
  });
});

// Test 7: Duplicate availability operations.
test('Repeated availability changes produce no duplicate audit events', async () => {
  const first = await deactivateService(admin, { serviceId }, randomUUID());

  const second = await deactivateService(admin, { serviceId }, randomUUID());

  assert.equal(first, true);
  assert.equal(second, false);

  assert.equal((await auditEvents()).length, 1);

  const third = await reactivateService(admin, { serviceId }, randomUUID());

  const fourth = await reactivateService(admin, { serviceId }, randomUUID());

  assert.equal(third, true);
  assert.equal(fourth, false);

  assert.equal((await auditEvents()).length, 2);
});

// Test 8: Deposit rounding to zero.
test('EC-26: refuse creation when the deposit rounds to zero', async () => {
  await assert.rejects(
    createService(
      admin,
      {
        ...newService,
        price: '0.04',
      },
      randomUUID(),
    ),
    (error) => {
      assert.equal(error.status, 400);
      assert.ok(error.fields.price);

      return true;
    },
  );

  assert.equal(await serviceCount(), 1);
  assert.equal((await auditEvents()).length, 0);
});

// Test 9: Remaining balance rounding to zero.
test('EC-26: refuse creation when the remaining balance is zero', async () => {
  await setDeposit(99);

  await assert.rejects(
    createService(
      admin,
      {
        ...newService,
        price: '0.50',
      },
      randomUUID(),
    ),
    { status: 400 },
  );

  assert.equal(await serviceCount(), 1);
  assert.equal((await auditEvents()).length, 0);
});

// Test 10: Reject invalid price updates.
test('BR-19: refuse an active service price producing a zero deposit', async () => {
  await assert.rejects(
    updateService(
      admin,
      {
        ...existingService,
        price: '0.04',
      },
      randomUUID(),
    ),
    { status: 400 },
  );

  await expectOriginalService();

  assert.equal((await auditEvents()).length, 0);
});

// Test 11: Reactivation must check the current deposit percentage.
test('EC-29: refuse reactivation when the current deposit is unchargeable', async () => {
  await prepareInactiveService(4);

  await assert.rejects(reactivateService(admin, { serviceId }, randomUUID()), { status: 400 });

  const service = await serviceState();

  assert.equal(service.is_active, false);
  assert.equal(service.price_pence, 4);

  assert.equal((await auditEvents()).length, 0);
});

// Test 12: Accept the smallest chargeable boundary.
test('BR-19: accept a 5p service with a 1p rounded deposit', async () => {
  const id = await createService(
    admin,
    {
      ...newService,
      price: '0.05',
    },
    randomUUID(),
  );

  const service = await serviceState(id);

  assert.equal(service.price_pence, 5);
  assert.equal(service.is_active, true);

  assert.equal((await auditEvents()).length, 1);
});

// Test 13: Preserve historical booking snapshots.
test('BR-30: editing a service preserves existing booking snapshots', async () => {
  await pool.query(
    `INSERT INTO pg_temp.booking (
       service_type_id,
       service_name_snapshot,
       duration_minutes_snapshot,
       price_pence_snapshot
     )
     VALUES ($1, 'Basic Service', 60, 6000)`,
    [serviceId],
  );

  await updateService(
    admin,
    {
      ...existingService,
      name: 'Updated Service',
      durationMinutes: '180',
      price: '200.00',
    },
    randomUUID(),
  );

  const service = await serviceState();

  assert.equal(service.name, 'Updated Service');
  assert.equal(service.duration_minutes, 180);
  assert.equal(service.price_pence, 20000);

  const { rows } = await pool.query(`
    SELECT
      service_type_id,
      service_name_snapshot,
      duration_minutes_snapshot,
      price_pence_snapshot
    FROM pg_temp.booking
  `);

  assert.equal(rows.length, 1);

  assert.deepEqual(rows[0], {
    service_type_id: serviceId,
    service_name_snapshot: 'Basic Service',
    duration_minutes_snapshot: 60,
    price_pence_snapshot: 6000,
  });
});

// Test 14: Role-based authorisation.
test('US-BK-17: technicians cannot manage garage services', async () => {
  const technician = {
    id: randomUUID(),
    role: 'TECHNICIAN',
  };

  await assert.rejects(listManagedServices(technician), { status: 403 });

  await assert.rejects(createService(technician, newService, randomUUID()), { status: 403 });

  await assert.rejects(updateService(technician, existingService, randomUUID()), { status: 403 });

  for (const action of [deactivateService, reactivateService]) {
    await assert.rejects(action(technician, { serviceId }, randomUUID()), { status: 403 });
  }

  await expectOriginalService();

  assert.equal(await serviceCount(), 1);
  assert.equal((await auditEvents()).length, 0);
});

// Test 15: Reject nonexistent services.
test('Nonexistent services cannot be modified or reactivated', async () => {
  const missingId = randomUUID();

  await assert.rejects(
    updateService(
      admin,
      {
        ...existingService,
        serviceId: missingId,
      },
      randomUUID(),
    ),
    { status: 404 },
  );

  for (const action of [deactivateService, reactivateService]) {
    await assert.rejects(action(admin, { serviceId: missingId }, randomUUID()), { status: 404 });
  }

  await expectOriginalService();

  assert.equal((await auditEvents()).length, 0);
});

// Test 16: Administrator listing includes inactive services.
test('W-36: administrator can retrieve active and inactive services', async () => {
  await prepareInactiveService();

  await createService(admin, newService, randomUUID());

  const services = await listManagedServices(admin);

  assert.equal(services.length, 2);

  const inactive = services.find((service) => service.id === serviceId);

  const active = services.find((service) => service.name === newService.name);

  assert.ok(inactive);
  assert.ok(active);

  assert.equal(inactive.isActive, false);
  assert.equal(active.isActive, true);
});

// Test 17: Atomic transaction rollback.
test('Audit failure rolls back the service price update', async () => {
  await pool.query(`
    ALTER TABLE pg_temp.audit_event
    ADD CONSTRAINT reject_service_audit
    CHECK (false) NOT VALID
  `);

  try {
    await assert.rejects(
      updateService(
        admin,
        {
          ...existingService,
          price: '150.00',
        },
        randomUUID(),
      ),
      {
        code: '23514',
        constraint: 'reject_service_audit',
      },
    );

    await expectOriginalService();

    assert.equal((await auditEvents()).length, 0);
  } finally {
    await pool.query(`
      ALTER TABLE pg_temp.audit_event
      DROP CONSTRAINT reject_service_audit
    `);
  }
});
