// T-23.1, US-BK-17, CFG-03
// PostgreSQL integration tests for garage closure management.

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

const { closeDay, reopenDay } = await import('../closure-service.js');

// Temporary tables belong to one PostgreSQL connection.
pool.options.max = 1;
pool.options.idleTimeoutMillis = 0;

// Fictional garage administrator identity.
const admin = {
  id: randomUUID(),
  role: 'GARAGE_ADMIN',
};

let day;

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
    CREATE TEMP TABLE calendar_day
      (LIKE public.calendar_day INCLUDING ALL);

    CREATE TEMP TABLE bay
      (LIKE public.bay INCLUDING ALL);

    CREATE TEMP TABLE audit_event
      (LIKE public.audit_event INCLUDING ALL);

    CREATE TEMP TABLE booking AS
      SELECT
        day,
        status,
        end_at,
        expires_at
      FROM public.booking
      WITH NO DATA;

    INSERT INTO bay (bay_number)
    VALUES (1), (2);
  `);

  // CFG-01: Calculate tomorrow using the garage time zone.
  const tomorrow = await pool.query(`
    SELECT to_char(
      (now() AT TIME ZONE 'Europe/London')::date + 1,
      'YYYY-MM-DD'
    ) AS day
  `);

  day = tomorrow.rows[0].day;
});

// Restore the original test conditions before every test.
beforeEach(async () => {
  await pool.query(`
    TRUNCATE
      pg_temp.calendar_day,
      pg_temp.audit_event,
      pg_temp.booking
  `);

  await pool.query('INSERT INTO pg_temp.calendar_day (day) VALUES ($1)', [day]);
});

// Closing the connection removes the temporary tables.
after(async () => {
  await pool.end();
});

// Retrieve the current closure status and audit event count.
async function state() {
  const { rows } = await pool.query(
    `SELECT
       is_closed,
       closure_reason,
       closed_by,
       closed_at IS NOT NULL AS stamped,
       (SELECT count(*)::int FROM audit_event) AS events
     FROM calendar_day
     WHERE day = $1`,
    [day],
  );

  assert.equal(rows.length, 1);

  return rows[0];
}

// Verify that the calendar date remains open.
async function expectOpen(events = 0) {
  assert.deepEqual(await state(), {
    is_closed: false,
    closure_reason: null,
    closed_by: null,
    stamped: false,
    events,
  });
}

// Create a fictional booking for the selected test date.
// Positive minutes represent an unexpired checkout hold.
// Negative minutes represent an expired checkout hold.
async function booking(status, minutes) {
  await pool.query(
    `INSERT INTO booking (
       day,
       status,
       end_at,
       expires_at
     )
     VALUES (
       $1::date,
       $2,
       ($1::date + time '12:00') AT TIME ZONE 'Europe/London',
       now() + $3::int * interval '1 minute'
     )`,
    [day, status, minutes],
  );
}

// Test 1: Successful closure and audit recording.
test('CFG-03: close a day and audit the session actor', async () => {
  const requestId = randomUUID();

  const result = await closeDay(
    admin,
    {
      day,
      closureReason: '  Shutdown  ',
    },
    requestId,
  );

  assert.equal(result, true);

  assert.deepEqual(await state(), {
    is_closed: true,
    closure_reason: 'Shutdown',
    closed_by: admin.id,
    stamped: true,
    events: 1,
  });

  const { rows } = await pool.query('SELECT * FROM audit_event');

  assert.equal(rows[0].action, 'DAY_CLOSED');
  assert.equal(rows[0].actor_user_id, admin.id);
  assert.equal(rows[0].request_id, requestId);

  assert.deepEqual(rows[0].details, {
    day,
    isClosed: {
      from: false,
      to: true,
    },
  });
});

// Test 2: Reopening clears closure metadata and retains the calendar row.
test('CFG-03: reopening keeps the calendar row and clears closure metadata', async () => {
  await closeDay(
    admin,
    {
      day,
      closureReason: 'Training',
    },
    randomUUID(),
  );

  const result = await reopenDay(admin, { day }, randomUUID());

  assert.equal(result, true);

  await expectOpen(2);

  const { rows } = await pool.query("SELECT * FROM audit_event WHERE action = 'DAY_REOPENED'");

  assert.equal(rows.length, 1);
  assert.equal(rows[0].details.day, day);
});

// Test 3: Identical operations must not create duplicate audit records.
test('Repeated operations produce no duplicate events', async () => {
  assert.equal(await reopenDay(admin, { day }, randomUUID()), false);

  await closeDay(admin, { day }, randomUUID());

  assert.equal(await closeDay(admin, { day }, randomUUID()), false);

  assert.equal((await state()).events, 1);
});

// Test 4: Only authorised administrators can manage closures.
test('Only garage administrators can close or reopen a day', async () => {
  const technician = {
    id: randomUUID(),
    role: 'TECHNICIAN',
  };

  for (const action of [closeDay, reopenDay]) {
    await assert.rejects(action(technician, { day }, randomUUID()), { status: 403 });
  }

  await expectOpen();
});

// Test 5: Reject a calendar date that does not exist.
test('Invalid calendar dates are rejected', async () => {
  await assert.rejects(
    closeDay(
      admin,
      {
        day: '2027-02-29',
      },
      randomUUID(),
    ),
    { status: 400 },
  );

  await expectOpen();
});

// Tests 6, 7 and 8: BR-31 active booking protection.
// Each active booking status must prevent closure.
for (const status of ['CONFIRMED', 'REASSIGNMENT_REQUIRED', 'PENDING_PAYMENT']) {
  test('BR-31: refuse closure for an active ' + status + ' booking', async () => {
    await booking(status, 15);

    await assert.rejects(closeDay(admin, { day }, randomUUID()), { status: 409 });

    await expectOpen();
  });
}

// Test 9: Expired payment holds must not prevent closure.
test('BR-04: an expired payment hold does not block closure', async () => {
  await booking('PENDING_PAYMENT', -15);

  const result = await closeDay(admin, { day }, randomUUID());

  assert.equal(result, true);

  assert.equal((await state()).is_closed, true);
});

// Test 10: Audit failure must roll back the closure.
test('Audit failure rolls back the closure', async () => {
  // Simulate an audit insertion failure on the temporary table.
  await pool.query(
    'ALTER TABLE pg_temp.audit_event ADD CONSTRAINT reject_close CHECK (false) NOT VALID',
  );

  try {
    await assert.rejects(closeDay(admin, { day }, randomUUID()), {
      code: '23514',
      constraint: 'reject_close',
    });

    await expectOpen();
  } finally {
    await pool.query('ALTER TABLE pg_temp.audit_event DROP CONSTRAINT reject_close');
  }
});
