// T-23.1, US-BK-17, CFG-03, BR-12, BR-31
// Concurrent booking and garage closure integration tests.

import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { after, before, beforeEach, test } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';

// Prevent execution outside the dedicated test database.
const url = new URL(process.env.DATABASE_URL);

assert.equal(url.pathname, '/garage_test', 'Run against garage_test only');

// Generate a unique schema shared by both database connections.
const schema = `garage_concurrency_${randomUUID().replaceAll('-', '')}`;

assert.match(schema, /^garage_concurrency_[a-f0-9]{32}$/);

// Restrict application queries to the isolated test schema.
url.searchParams.set(
  'options',
  `-c search_path=${schema} -c lock_timeout=10000 -c statement_timeout=15000`,
);

process.env.DATABASE_URL = url.toString();

const { pool } = await import('../../../shared/db.js');

const { closeDay } = await import('../closure-service.js');

const { ConflictError } = await import('../../../shared/errors.js');

// One connection simulates the booking transaction.
// The other executes the actual closure service.
pool.options.max = 2;
pool.options.idleTimeoutMillis = 0;

const admin = {
  id: randomUUID(),
  role: 'GARAGE_ADMIN',
};

let day;
let schemaCreated = false;

// Prepare isolated tables accessible to both connections.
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
    CREATE TABLE "${schema}".calendar_day
      (LIKE public.calendar_day INCLUDING ALL);

    CREATE TABLE "${schema}".bay
      (LIKE public.bay INCLUDING ALL);

    CREATE TABLE "${schema}".audit_event
      (LIKE public.audit_event INCLUDING ALL);

    CREATE TABLE "${schema}".booking AS
      SELECT
        day,
        status,
        end_at,
        expires_at
      FROM public.booking
      WITH NO DATA;

    INSERT INTO "${schema}".bay (bay_number)
    VALUES (1), (2);
  `);

  const tomorrow = await pool.query(`
    SELECT to_char(
      (now() AT TIME ZONE 'Europe/London')::date + 1,
      'YYYY-MM-DD'
    ) AS day
  `);

  day = tomorrow.rows[0].day;
});

// Restore predictable database conditions before every test.
beforeEach(async () => {
  await pool.query(`
    TRUNCATE
      "${schema}".booking,
      "${schema}".calendar_day,
      "${schema}".audit_event
  `);

  await pool.query(
    `INSERT INTO "${schema}".calendar_day (day)
     VALUES ($1::date)`,
    [day],
  );
});

// Remove only the isolated objects created by this test.
after(async () => {
  try {
    if (schemaCreated) {
      await pool.query(`
        DROP TABLE IF EXISTS "${schema}".booking;
        DROP TABLE IF EXISTS "${schema}".audit_event;
        DROP TABLE IF EXISTS "${schema}".bay;
        DROP TABLE IF EXISTS "${schema}".calendar_day;

        DROP SCHEMA "${schema}";
      `);
    }
  } finally {
    await pool.end();
  }
});

// Verify that a second PostgreSQL connection is genuinely blocked.
// Poll the PostgreSQL lock manager instead of relying on a fixed delay.
async function waitForBlockedClosure(client, bookingPid, closurePid) {
  const deadline = Date.now() + 5000;

  while (Date.now() < deadline) {
    const { rows } = await client.query(
      `SELECT
         $1::int = ANY(pg_blocking_pids($2::int)) AS blocked`,
      [bookingPid, closurePid],
    );

    if (rows[0].blocked) {
      return true;
    }

    await delay(25);
  }

  throw new Error('The closure transaction did not wait for the booking lock.');
}

// Read the resulting calendar state and associated records.
async function state() {
  const { rows } = await pool.query(
    `SELECT
       is_closed,
       closure_reason,
       closed_by,
       closed_at IS NOT NULL AS closure_timestamp_recorded,
       (
         SELECT count(*)::int
         FROM "${schema}".booking
         WHERE day = $1::date
       ) AS bookings,
       (
         SELECT count(*)::int
         FROM "${schema}".audit_event
         WHERE action = 'DAY_CLOSED'
       ) AS closure_events
     FROM "${schema}".calendar_day
     WHERE day = $1::date`,
    [day],
  );

  assert.equal(rows.length, 1);

  return rows[0];
}

// Retrieve audit details for successful closure verification.
async function closureAudit() {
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
    WHERE action = 'DAY_CLOSED'
  `);

  return rows;
}

// Execute a simulated booking transaction concurrently with
// the genuine garage closure service.
async function concurrentClosure(commitBooking) {
  const bookingClient = await pool.connect();

  let transactionOpen = false;
  let closurePromise;

  const requestId = randomUUID();

  try {
    // Confirm that both connections use the isolated schema.
    const bookingConnection = await bookingClient.query(`
      SELECT
        pg_backend_pid() AS pid,
        current_database() AS database_name,
        current_schema() AS schema_name
    `);

    const bookingPid = bookingConnection.rows[0].pid;

    assert.equal(bookingConnection.rows[0].database_name, 'garage_test');

    assert.equal(bookingConnection.rows[0].schema_name, schema);

    // Reserve and identify the connection that the closure
    // service will obtain from the shared pool.
    const closureClient = await pool.connect();

    let closurePid;

    try {
      const connection = await closureClient.query(`
        SELECT
          pg_backend_pid() AS pid,
          current_database() AS database_name,
          current_schema() AS schema_name
      `);

      closurePid = connection.rows[0].pid;

      assert.equal(connection.rows[0].database_name, 'garage_test');

      assert.equal(connection.rows[0].schema_name, schema);

      assert.notEqual(bookingPid, closurePid);
    } finally {
      closureClient.release();
    }

    await bookingClient.query('BEGIN');

    transactionOpen = true;

    // BR-12: The booking transaction acquires the calendar lock.
    const locked = await bookingClient.query(
      `SELECT day
       FROM "${schema}".calendar_day
       WHERE day = $1::date
       FOR UPDATE`,
      [day],
    );

    assert.equal(locked.rowCount, 1);

    // Simulate a confirmed booking that has not yet committed.
    await bookingClient.query(
      `INSERT INTO "${schema}".booking (
         day,
         status,
         end_at,
         expires_at
       )
       VALUES (
         $1::date,
         'CONFIRMED',
         ($1::date + time '12:00') AT TIME ZONE 'Europe/London',
         now() + interval '15 minutes'
       )`,
      [day],
    );

    // Start the actual administrator closure operation.
    // Handle both outcomes immediately to prevent an unhandled
    // promise rejection while inspecting PostgreSQL locks.
    closurePromise = closeDay(
      admin,
      {
        day,
        closureReason: 'Planned maintenance',
      },
      requestId,
    ).then(
      (value) => ({
        success: true,
        value,
      }),
      (error) => ({
        success: false,
        error,
      }),
    );

    // Verify that PostgreSQL has blocked the closure connection.
    const blocked = await waitForBlockedClosure(bookingClient, bookingPid, closurePid);

    assert.equal(blocked, true);

    // Release the calendar lock through either commit or rollback.
    if (commitBooking) {
      await bookingClient.query('COMMIT');
    } else {
      await bookingClient.query('ROLLBACK');
    }

    transactionOpen = false;

    const result = await closurePromise;

    return {
      result,
      requestId,
      bookingPid,
      closurePid,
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

    // Allow any pending closure transaction to finish before
    // another test or schema cleanup begins.
    if (closurePromise) {
      await closurePromise;
    }
  }
}

// Test 1: A committed booking must prevent the waiting closure.
test(
  'BR-12 and BR-31: concurrent confirmed booking prevents garage closure',
  { timeout: 25000 },
  async () => {
    const outcome = await concurrentClosure(true);

    assert.notEqual(outcome.bookingPid, outcome.closurePid);

    assert.equal(outcome.blocked, true);

    assert.equal(outcome.result.success, false);

    assert.ok(
      outcome.result.error instanceof ConflictError,
      `Expected ConflictError, received ${outcome.result.error}`,
    );

    const current = await state();

    assert.equal(current.is_closed, false);
    assert.equal(current.closure_reason, null);
    assert.equal(current.closed_by, null);
    assert.equal(current.closure_timestamp_recorded, false);

    assert.equal(current.bookings, 1);
    assert.equal(current.closure_events, 0);

    assert.deepEqual(await closureAudit(), []);
  },
);

// Test 2: A rolled-back booking must release the closure operation.
test(
  'BR-12 and CFG-03: booking rollback releases the calendar lock and permits closure',
  { timeout: 25000 },
  async () => {
    const outcome = await concurrentClosure(false);

    assert.notEqual(outcome.bookingPid, outcome.closurePid);

    assert.equal(outcome.blocked, true);

    assert.equal(
      outcome.result.success,
      true,
      `Unexpected closure failure: ${outcome.result.error}`,
    );

    assert.equal(outcome.result.value, true);

    const current = await state();

    assert.equal(current.is_closed, true);

    assert.equal(current.closure_reason, 'Planned maintenance');

    assert.equal(current.closed_by, admin.id);
    assert.equal(current.closure_timestamp_recorded, true);

    assert.equal(current.bookings, 0);
    assert.equal(current.closure_events, 1);

    const audit = await closureAudit();

    assert.equal(audit.length, 1);

    assert.equal(audit[0].action, 'DAY_CLOSED');
    assert.equal(audit[0].entity_type, 'CALENDAR_DAY');
    assert.equal(audit[0].actor_type, 'USER');
    assert.equal(audit[0].actor_user_id, admin.id);

    assert.equal(audit[0].actor_role_snapshot, 'GARAGE_ADMIN');

    assert.equal(audit[0].request_id, outcome.requestId);

    assert.deepEqual(audit[0].details, {
      day,
      isClosed: {
        from: false,
        to: true,
      },
    });
  },
);
