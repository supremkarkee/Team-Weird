// T-23.1, US-BK-17, CFG-08, BR-12, BR-31
// Concurrent booking and garage bay retirement integration tests.

import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { after, before, beforeEach, test } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';

// Prevent execution outside the dedicated test database.
const url = new URL(process.env.DATABASE_URL);

assert.equal(url.pathname, '/garage_test', 'Run against garage_test only');

// Generate a unique schema shared by both PostgreSQL connections.
const schema = `bay_concurrency_${randomUUID().replaceAll('-', '')}`;

assert.match(schema, /^bay_concurrency_[a-f0-9]{32}$/);

// Restrict all application queries to the isolated test schema.
url.searchParams.set(
  'options',
  `-c search_path=${schema} -c lock_timeout=10000 -c statement_timeout=15000`,
);

process.env.DATABASE_URL = url.toString();

const { pool } = await import('../../../shared/db.js');
const { retireBay } = await import('../bay-service.js');
const { ConflictError } = await import('../../../shared/errors.js');

// One connection simulates booking.
// The second executes the genuine bay retirement service.
pool.options.max = 2;
pool.options.idleTimeoutMillis = 0;

const admin = {
  id: randomUUID(),
  role: 'GARAGE_ADMIN',
};

const form = {
  bayNumber: '2',
};

let day;
let schemaCreated = false;

// Prepare isolated database tables.
before(async () => {
  const { rows } = await pool.query(`
    SELECT
      current_database() AS database_name,
      current_setting('search_path') AS search_path,
      current_setting('transaction_isolation') AS isolation_level
  `);

  assert.equal(rows[0].database_name, 'garage_test');
  assert.equal(rows[0].search_path, schema);
  assert.equal(rows[0].isolation_level, 'read committed');

  await pool.query(`CREATE SCHEMA "${schema}"`);

  schemaCreated = true;

  await pool.query(`
    CREATE TABLE "${schema}".garage_config
      (LIKE public.garage_config INCLUDING ALL);

    CREATE TABLE "${schema}".calendar_day
      (LIKE public.calendar_day INCLUDING ALL);

    CREATE TABLE "${schema}".bay
      (LIKE public.bay INCLUDING ALL);

    CREATE TABLE "${schema}".audit_event
      (LIKE public.audit_event INCLUDING ALL);

    CREATE TABLE "${schema}".booking AS
      SELECT
        day,
        bay_number,
        status,
        end_at,
        expires_at
      FROM public.booking
      WITH NO DATA;

    INSERT INTO "${schema}".garage_config (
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

  const tomorrow = await pool.query(`
    SELECT to_char(
      (now() AT TIME ZONE 'Europe/London')::date + 1,
      'YYYY-MM-DD'
    ) AS day
  `);

  day = tomorrow.rows[0].day;
});

// Restore predictable conditions before each test.
beforeEach(async () => {
  await pool.query(`
    TRUNCATE
      "${schema}".booking,
      "${schema}".calendar_day,
      "${schema}".bay,
      "${schema}".audit_event;

    INSERT INTO "${schema}".bay (bay_number)
    VALUES (1), (2), (3), (4);
  `);

  await pool.query(
    `INSERT INTO "${schema}".calendar_day (day)
     VALUES ($1::date)`,
    [day],
  );
});

// Remove only database objects created by this test file.
after(async () => {
  try {
    if (schemaCreated) {
      await pool.query(`
        DROP TABLE IF EXISTS "${schema}".booking;
        DROP TABLE IF EXISTS "${schema}".audit_event;
        DROP TABLE IF EXISTS "${schema}".bay;
        DROP TABLE IF EXISTS "${schema}".calendar_day;
        DROP TABLE IF EXISTS "${schema}".garage_config;

        DROP SCHEMA "${schema}";
      `);
    }
  } finally {
    await pool.end();
  }
});

// Verify genuine PostgreSQL lock contention.
async function waitForBlockedRetirement(client, bookingPid, retirementPid) {
  const deadline = Date.now() + 5000;

  while (Date.now() < deadline) {
    const { rows } = await client.query(
      `SELECT
         $1::int = ANY(pg_blocking_pids($2::int)) AS blocked`,
      [bookingPid, retirementPid],
    );

    if (rows[0].blocked) {
      return true;
    }

    await delay(25);
  }

  throw new Error('Bay retirement did not wait for the booking calendar lock.');
}

// Retrieve the resulting bay state and relevant record counts.
async function state() {
  const { rows } = await pool.query(`
    SELECT
      bay_number,
      is_active,
      deactivated_at IS NOT NULL AS timestamp_recorded,
      (
        SELECT count(*)::int
        FROM "${schema}".booking
        WHERE bay_number = 2
      ) AS bookings,
      (
        SELECT count(*)::int
        FROM "${schema}".audit_event
        WHERE action = 'BAY_RETIRED'
      ) AS retirement_events
    FROM "${schema}".bay
    WHERE bay_number = 2
  `);

  assert.equal(rows.length, 1);

  return rows[0];
}

// Retrieve retirement audit records.
async function retirementAudit() {
  const { rows } = await pool.query(`
    SELECT
      action,
      entity_type,
      actor_type,
      actor_user_id,
      actor_role_snapshot,
      request_id,
      details
    FROM "${schema}".audit_event
    WHERE action = 'BAY_RETIRED'
  `);

  return rows;
}

// Simulate a booking transaction alongside the actual retirement service.
async function concurrentRetirement(commitBooking) {
  const bookingClient = await pool.connect();

  let transactionOpen = false;
  let retirementPromise;

  const requestId = randomUUID();

  try {
    const bookingConnection = await bookingClient.query(`
      SELECT
        pg_backend_pid() AS pid,
        current_database() AS database_name,
        current_schema() AS schema_name
    `);

    const bookingPid = bookingConnection.rows[0].pid;

    assert.equal(bookingConnection.rows[0].database_name, 'garage_test');
    assert.equal(bookingConnection.rows[0].schema_name, schema);

    // Identify the independent retirement connection.
    const retirementClient = await pool.connect();

    let retirementPid;

    try {
      const connection = await retirementClient.query(`
        SELECT
          pg_backend_pid() AS pid,
          current_database() AS database_name,
          current_schema() AS schema_name
      `);

      retirementPid = connection.rows[0].pid;

      assert.equal(connection.rows[0].database_name, 'garage_test');
      assert.equal(connection.rows[0].schema_name, schema);

      assert.notEqual(bookingPid, retirementPid);
    } finally {
      retirementClient.release();
    }

    await bookingClient.query('BEGIN');

    transactionOpen = true;

    // BR-12: Booking acquires the calendar row first.
    const calendarLock = await bookingClient.query(
      `SELECT day
       FROM "${schema}".calendar_day
       WHERE day = $1::date
       FOR UPDATE`,
      [day],
    );

    assert.equal(calendarLock.rowCount, 1);

    // Start the genuine retirement operation while booking
    // holds only the calendar lock.
    retirementPromise = retireBay(admin, form, requestId).then(
      (value) => ({
        success: true,
        value,
      }),
      (error) => ({
        success: false,
        error,
      }),
    );

    // Confirm that retirement is waiting for booking.
    const blocked = await waitForBlockedRetirement(bookingClient, bookingPid, retirementPid);

    assert.equal(blocked, true);

    // BR-12: Retirement must not already hold the bay lock.
    // NOWAIT fails immediately if the lock order is reversed.
    const bayLock = await bookingClient.query(`
      SELECT bay_number, is_active
      FROM "${schema}".bay
      WHERE bay_number = 2
      FOR UPDATE NOWAIT
    `);

    assert.equal(bayLock.rowCount, 1);
    assert.equal(bayLock.rows[0].is_active, true);

    // Simulate a confirmed booking within the locked transaction.
    await bookingClient.query(
      `INSERT INTO "${schema}".booking (
         day,
         bay_number,
         status,
         end_at,
         expires_at
       )
       VALUES (
         $1::date,
         2,
         'CONFIRMED',
         ($1::date + time '12:00') AT TIME ZONE 'Europe/London',
         now() + interval '15 minutes'
       )`,
      [day],
    );

    if (commitBooking) {
      await bookingClient.query('COMMIT');
    } else {
      await bookingClient.query('ROLLBACK');
    }

    transactionOpen = false;

    const result = await retirementPromise;

    return {
      result,
      requestId,
      bookingPid,
      retirementPid,
      blocked,
    };
  } finally {
    try {
      if (transactionOpen) {
        await bookingClient.query('ROLLBACK');
      }
    } finally {
      bookingClient.release();
    }

    if (retirementPromise) {
      await retirementPromise;
    }
  }
}

// Test 1: A committed booking prevents retirement.
test(
  'BR-12 and BR-31: concurrent confirmed booking prevents bay retirement',
  { timeout: 25000 },
  async () => {
    const outcome = await concurrentRetirement(true);

    assert.notEqual(outcome.bookingPid, outcome.retirementPid);
    assert.equal(outcome.blocked, true);
    assert.equal(outcome.result.success, false);

    assert.ok(
      outcome.result.error instanceof ConflictError,
      `Expected ConflictError, received ${outcome.result.error}`,
    );

    const current = await state();

    assert.equal(current.bay_number, 2);
    assert.equal(current.is_active, true);
    assert.equal(current.timestamp_recorded, false);
    assert.equal(current.bookings, 1);
    assert.equal(current.retirement_events, 0);

    assert.deepEqual(await retirementAudit(), []);
  },
);

// Test 2: A rolled-back booking permits retirement.
test(
  'BR-12 and CFG-08: booking rollback releases locks and permits audited bay retirement',
  { timeout: 25000 },
  async () => {
    const outcome = await concurrentRetirement(false);

    assert.notEqual(outcome.bookingPid, outcome.retirementPid);
    assert.equal(outcome.blocked, true);

    assert.equal(
      outcome.result.success,
      true,
      `Unexpected retirement failure: ${outcome.result.error}`,
    );

    assert.equal(outcome.result.value, true);

    const current = await state();

    assert.equal(current.bay_number, 2);
    assert.equal(current.is_active, false);
    assert.equal(current.timestamp_recorded, true);
    assert.equal(current.bookings, 0);
    assert.equal(current.retirement_events, 1);

    const audit = await retirementAudit();

    assert.equal(audit.length, 1);
    assert.equal(audit[0].action, 'BAY_RETIRED');
    assert.equal(audit[0].entity_type, 'BAY');
    assert.equal(audit[0].actor_type, 'USER');
    assert.equal(audit[0].actor_user_id, admin.id);
    assert.equal(audit[0].actor_role_snapshot, 'GARAGE_ADMIN');
    assert.equal(audit[0].request_id, outcome.requestId);

    assert.deepEqual(audit[0].details, {
      bayNumber: 2,
      isActive: {
        from: true,
        to: false,
      },
    });
  },
);
