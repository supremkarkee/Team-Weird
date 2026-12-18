// T-24.1 / #59. Real PostgreSQL tests, only ever against the garage_test database.
// Read tests roll back. Lock tests must commit, so they delete their own 2099 dates and bays.
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { after, before, test } from 'node:test';
import { setTimeout as sleep } from 'node:timers/promises';
import { pool, withTransaction, closePool } from '../../../shared/db.js';
import { NotFoundError } from '../../../shared/errors.js';
import * as garage from '../index.js';

const LOCK_DAYS = ['2099-03-10', '2099-03-11', '2099-03-12'];
const LOCK_BAYS = [24011, 24012];

async function deleteLockDays() {
  await pool.query('DELETE FROM calendar_day WHERE day = ANY ($1::date[])', [LOCK_DAYS]);
}

async function deleteLockBays() {
  await pool.query('DELETE FROM bay WHERE bay_number = ANY ($1::int[])', [LOCK_BAYS]);
}

before(async () => {
  const { rows } = await pool.query('SELECT current_database() AS name');
  assert.equal(rows[0].name, 'garage_test', 'These tests need the garage_test database');
  await deleteLockDays();
  await deleteLockBays();
  // Retired, so no other test file can see them as free bays.
  await pool.query('INSERT INTO bay (bay_number, is_active) SELECT unnest($1::int[]), false', [
    LOCK_BAYS,
  ]);
});

after(async () => {
  try {
    await deleteLockDays();
    await deleteLockBays();
  } finally {
    await closePool();
  }
});

/** Run a test inside a transaction that is always rolled back. */
async function rolledBack(run) {
  const rollback = new Error('Roll back the test data');
  await assert.rejects(
    withTransaction(async (db) => {
      await run(db);
      throw rollback;
    }),
    (error) => {
      if (error !== rollback) throw error;
      return true;
    },
  );
}

async function addTechnician(db) {
  const id = randomUUID();
  await db.query(`INSERT INTO app_user (id, email, role) VALUES ($1, $2, 'TECHNICIAN')`, [
    id,
    `${id}@test.invalid`,
  ]);
  await db.query(`INSERT INTO staff_profile (user_id, full_name) VALUES ($1, 'T24 Tech')`, [id]);
  return id;
}

test('T-24.1: active services are returned and switched-off services are left out', async () => {
  await rolledBack(async (db) => {
    await db.query(
      `INSERT INTO service_type (name, duration_minutes, price_pence, is_active)
       VALUES ('T24 Long', 120, 9000, true), ('T24 Short', 60, 5000, true), ('T24 Off', 60, 5000, false)`,
    );
    const services = await garage.listActiveServices({ db });
    const mine = services.filter((s) => s.name.startsWith('T24 '));
    assert.deepEqual(
      mine.map((s) => [s.name, s.durationMinutes, s.pricePence]),
      [
        ['T24 Short', 60, 5000],
        ['T24 Long', 120, 9000],
      ],
    );
  });
});

test('T-24.1: settings are returned with HH:MM times', async () => {
  await rolledBack(async (db) => {
    await db.query('DELETE FROM garage_config');
    await db.query(
      `INSERT INTO garage_config (time_zone, operating_days, opening_time, closing_time,
         horizon_days, deposit_percent, self_cancel_minutes, max_active_bookings,
         max_checkout_holds, no_show_grace_minutes)
       VALUES ('Europe/London', 'MON-FRI', '09:00', '17:00', 60, 10, 120, 2, 1, 30)`,
    );
    assert.deepEqual(await garage.getSettings({ db }), {
      timeZone: 'Europe/London',
      operatingWeekdays: [1, 2, 3, 4, 5],
      openingTime: '09:00',
      closingTime: '17:00',
      horizonDays: 60,
      depositPercent: 10,
      selfCancelMinutes: 120,
      maxActiveBookings: 2,
      maxCheckoutHolds: 1,
      noShowGraceMinutes: 30,
      contactPhone: null,
      contactEmail: null,
      contactAddress: null,
    });
  });
});

test('T-24.1 / CFG-02: operating days become ISO weekdays, and unreadable text is an error', async () => {
  // Only the settings query runs, so a fake connection is enough.
  const settingsFor = (text) =>
    garage.getSettings({ db: { query: async () => ({ rows: [{ operating_days: text }] }) } });

  for (const [text, expected] of [
    ['MON-FRI', [1, 2, 3, 4, 5]],
    ['MON-SUN', [1, 2, 3, 4, 5, 6, 7]],
    ['SAT', [6]],
    ['MON,WED-FRI,SUN', [1, 3, 4, 5, 7]],
  ]) {
    assert.deepEqual((await settingsFor(text)).operatingWeekdays, expected, text);
  }
  for (const text of [
    '',
    'mon-fri',
    'MON - FRI',
    'MON-',
    'MON-WED-FRI',
    'FRI-MON',
    'MON,MON',
    'MON-WED,TUE',
    'TUE,MON',
    'MON,',
    'FUN',
  ]) {
    await assert.rejects(settingsFor(text), /operating_days cannot be read/, text);
  }
});

test('T-24.1: missing settings are an error, not an empty result', async () => {
  await rolledBack(async (db) => {
    await db.query('DELETE FROM garage_config');
    await assert.rejects(garage.getSettings({ db }), /garage_config row is missing/);
  });
});

test('T-24.1 / BR-10: active bays are lowest number first, without retired bays', async () => {
  await rolledBack(async (db) => {
    await db.query(
      `INSERT INTO bay (bay_number, is_active) VALUES (24003, true), (24001, true), (24002, false)`,
    );
    const bays = await garage.listActiveBays({ db });
    const mine = bays.map((b) => b.bayNumber).filter((n) => n > 24000 && n < 24010);
    assert.deepEqual(mine, [24001, 24003]);
  });
});

test('T-24.1 / BR-01: closed days include both end dates and leave out open days', async () => {
  await rolledBack(async (db) => {
    await db.query(
      `INSERT INTO calendar_day (day, is_closed, closure_reason)
       VALUES ('2099-06-15', true, 'Shutdown'), ('2099-06-16', false, NULL),
              ('2099-06-17', true, 'Training'), ('2099-06-18', true, 'Outside the range')`,
    );
    assert.deepEqual(await garage.listClosedDays('2099-06-15', '2099-06-17', { db }), [
      { day: '2099-06-15', closureReason: 'Shutdown' },
      { day: '2099-06-17', closureReason: 'Training' },
    ]);
    assert.deepEqual(await garage.listClosedDays('2099-07-01', '2099-07-02', { db }), []);
  });
});

test('T-24.1 / BR-03: only current absences that overlap the time range are returned', async () => {
  await rolledBack(async (db) => {
    const technicianId = await addTechnician(db);
    const add = (startAt, endAt, deletedAt = null) =>
      db.query(
        `INSERT INTO technician_unavailability
           (technician_id, start_at, end_at, category, created_by, deleted_at)
         VALUES ($1, $2, $3, 'LEAVE', $1, $4)`,
        [technicianId, startAt, endAt, deletedAt],
      );
    await add('2099-06-15T08:00:00Z', '2099-06-15T09:00:00Z'); // ends as the range starts
    await add('2099-06-15T08:00:00Z', '2099-06-15T10:00:00Z'); // overlaps
    await add('2099-06-15T12:00:00Z', '2099-06-15T13:00:00Z'); // starts as the range ends
    await add('2099-06-15T10:00:00Z', '2099-06-15T11:00:00Z', '2026-12-01T00:00:00Z'); // removed

    assert.deepEqual(
      await garage.listUnavailability('2099-06-15T09:00:00Z', '2099-06-15T12:00:00Z', { db }),
      [
        {
          technicianId,
          startAt: '2099-06-15T08:00:00.000Z',
          endAt: '2099-06-15T10:00:00.000Z',
        },
      ],
    );
  });
});

test('T-24.1: invalid dates and times are refused', async () => {
  await assert.rejects(garage.listClosedDays('2099-02-30', '2099-03-01'), TypeError);
  await assert.rejects(garage.listClosedDays('2099-06-17', '2099-06-15'), TypeError);
  await assert.rejects(
    garage.listUnavailability('2099-06-15T09:00:00', '2099-06-15T10:00:00'), // no offset
    TypeError,
  );
  await assert.rejects(
    garage.listUnavailability('2099-06-15T10:00:00Z', '2099-06-15T10:00:00Z'), // no length
    TypeError,
  );
  await withTransaction(async (db) => {
    for (const bad of [undefined, [], ['tomorrow'], ['2099-02-30'], [new Date()]]) {
      await assert.rejects(garage.lockDays(bad, { db }), TypeError);
    }
    for (const bad of [undefined, [], ['1'], [0], [1.5], [null]]) {
      await assert.rejects(garage.lockBays(bad, { db }), TypeError);
    }
  });
});

test('T-24.1: database failures reach the caller', async () => {
  const failure = new Error('Synthetic database failure');
  const db = {
    async query() {
      throw failure;
    },
  };
  const sameError = (error) => error === failure;
  await assert.rejects(garage.listActiveServices({ db }), sameError);
  await assert.rejects(garage.listActiveBays({ db }), sameError);
  await assert.rejects(
    withTransaction(() => garage.lockDays(['2099-06-15'], { db })),
    sameError,
  );
  await assert.rejects(
    withTransaction(() => garage.lockBays([1], { db })),
    sameError,
  );
});

test('T-24.1 / BR-12: lockDays refuses to run without a transaction', async () => {
  await assert.rejects(garage.lockDays(['2099-06-15'], { db: pool }), TypeError);
  await assert.rejects(
    withTransaction(() => garage.lockDays(['2099-06-15'])),
    TypeError,
  );
});

test('T-24.1 / BR-12: lockBays refuses to run without a transaction', async () => {
  await assert.rejects(garage.lockBays(LOCK_BAYS, { db: pool }), TypeError);
  await assert.rejects(
    withTransaction(() => garage.lockBays(LOCK_BAYS)),
    TypeError,
  );
});

test('T-24.1 / BR-12: lockBays refuses an unknown bay', async () => {
  await rolledBack(async (db) => {
    await garage.lockBays([LOCK_BAYS[0], LOCK_BAYS[0]], { db }); // a repeat is not an unknown bay
    await assert.rejects(garage.lockBays([LOCK_BAYS[0], 24099], { db }), NotFoundError);
  });
});

test('T-24.1 / BR-12: lockDays creates missing days once and keeps existing closures', async () => {
  await rolledBack(async (db) => {
    await db.query(
      `INSERT INTO calendar_day (day, is_closed, closure_reason)
       VALUES ('2099-06-16', true, 'Shutdown')`,
    );
    await garage.lockDays(['2099-06-17', '2099-06-15', '2099-06-16', '2099-06-15'], { db });
    const { rows } = await db.query(
      `SELECT to_char(day, 'YYYY-MM-DD') AS day, is_closed, closure_reason
       FROM calendar_day WHERE day BETWEEN '2099-06-15' AND '2099-06-17' ORDER BY day`,
    );
    assert.deepEqual(rows, [
      { day: '2099-06-15', is_closed: false, closure_reason: null },
      { day: '2099-06-16', is_closed: true, closure_reason: 'Shutdown' },
      { day: '2099-06-17', is_closed: false, closure_reason: null },
    ]);
  });
});

/** True once PostgreSQL reports that `pid` is waiting for another transaction (5 s limit). */
async function isBlocked(pid) {
  for (let attempt = 0; attempt < 250; attempt += 1) {
    const { rows } = await pool.query('SELECT cardinality(pg_blocking_pids($1)) > 0 AS blocked', [
      pid,
    ]);
    if (rows[0].blocked) return true;
    await sleep(20);
  }
  return false;
}

/** Two bookings lock the same days or bays. Returns the order in which things happened. */
async function race(firstRows, secondRows, lock = garage.lockDays) {
  const events = [];
  const firstHasLock = Promise.withResolvers();
  const letFirstFinish = Promise.withResolvers();
  const secondPid = Promise.withResolvers();

  const first = withTransaction(async (db) => {
    await lock(firstRows, { db });
    events.push('first locked');
    firstHasLock.resolve();
    await letFirstFinish.promise;
    events.push('first finished');
  });
  await Promise.race([firstHasLock.promise, first]);

  const second = withTransaction(async (db) => {
    const { rows } = await db.query('SELECT pg_backend_pid() AS pid');
    secondPid.resolve(rows[0].pid);
    await lock(secondRows, { db });
    events.push('second locked');
  });

  let blocked;
  try {
    blocked = await isBlocked(await secondPid.promise);
  } finally {
    letFirstFinish.resolve();
    await Promise.all([first, second]);
  }
  return { blocked, events };
}

const ONE_AT_A_TIME = {
  blocked: true,
  events: ['first locked', 'first finished', 'second locked'],
};

test('T-24.1 / BR-12, EC-10: a second booking waits for a brand-new day', async () => {
  await deleteLockDays();
  assert.deepEqual(await race([LOCK_DAYS[0]], [LOCK_DAYS[0]]), ONE_AT_A_TIME);
});

test('T-24.1 / BR-12: a second booking waits for a day that already exists', async () => {
  await pool.query('INSERT INTO calendar_day (day) VALUES ($1) ON CONFLICT DO NOTHING', [
    LOCK_DAYS[0],
  ]);
  assert.deepEqual(await race([LOCK_DAYS[0]], [LOCK_DAYS[0]]), ONE_AT_A_TIME);
});

test('T-24.1 / BR-12: days are locked earliest first, whatever order they are given in', async () => {
  const [, early, late] = LOCK_DAYS;
  await withTransaction((db) => garage.lockDays([early, late], { db })); // make sure both exist
  const waiterPid = Promise.withResolvers();
  let waiter;

  await withTransaction(async (db) => {
    await garage.lockDays([early], { db });
    waiter = withTransaction(async (waiterDb) => {
      const { rows } = await waiterDb.query('SELECT pg_backend_pid() AS pid');
      waiterPid.resolve(rows[0].pid);
      await garage.lockDays([late, early], { db: waiterDb });
    });
    assert.equal(await isBlocked(await waiterPid.promise), true);
    // The waiter is stuck on the early day, so it must not be holding the late one.
    // NOWAIT fails at once if it is.
    await db.query('SELECT day FROM calendar_day WHERE day = $1 FOR UPDATE NOWAIT', [late]);
  });
  await waiter;
});

test('T-24.1 / BR-12: a second booking waits for the same bay', async () => {
  const bay = [LOCK_BAYS[0]];
  assert.deepEqual(await race(bay, bay, garage.lockBays), ONE_AT_A_TIME);
});

test('T-24.1 / BR-12: bays are locked lowest first, whatever order they are given in', async () => {
  const [low, high] = LOCK_BAYS;
  const waiterPid = Promise.withResolvers();
  let waiter;

  await withTransaction(async (db) => {
    await garage.lockBays([low], { db });
    waiter = withTransaction(async (waiterDb) => {
      const { rows } = await waiterDb.query('SELECT pg_backend_pid() AS pid');
      waiterPid.resolve(rows[0].pid);
      await garage.lockBays([high, low], { db: waiterDb });
    });
    assert.equal(await isBlocked(await waiterPid.promise), true);
    // As above: the waiter must not be holding the high bay yet.
    await db.query('SELECT bay_number FROM bay WHERE bay_number = $1 FOR UPDATE NOWAIT', [high]);
  });
  await waiter;
});

test('T-23.2 / US-PUB-01: settings include the garage contact details', async () => {
  await rolledBack(async (db) => {
    await db.query('DELETE FROM garage_config');
    await db.query(
      `INSERT INTO garage_config (time_zone, operating_days, opening_time, closing_time,
         horizon_days, deposit_percent, self_cancel_minutes, max_active_bookings,
         max_checkout_holds, no_show_grace_minutes,
         contact_phone, contact_email, contact_address)
       VALUES ('Europe/London', 'MON-FRI', '09:00', '17:00', 60, 10, 120, 2, 1, 30,
         '+447700900123', 'hello@garage.example.test', '1 Test Street, Testtown TE1 1ST')`,
    );
    const settings = await garage.getSettings({ db });
    assert.equal(settings.contactPhone, '+447700900123');
    assert.equal(settings.contactEmail, 'hello@garage.example.test');
    assert.equal(settings.contactAddress, '1 Test Street, Testtown TE1 1ST');
  });
});

test('T-23.2: the database refuses a phone number that is not +44 E.164', async () => {
  await rolledBack(async (db) => {
    await db.query('DELETE FROM garage_config');
    await assert.rejects(
      db.query(
        `INSERT INTO garage_config (time_zone, operating_days, opening_time, closing_time,
           horizon_days, deposit_percent, self_cancel_minutes, max_active_bookings,
           max_checkout_holds, no_show_grace_minutes, contact_phone)
         VALUES ('Europe/London', 'MON-FRI', '09:00', '17:00', 60, 10, 120, 2, 1, 30,
           '07700 900123')`,
      ),
      /garage_config_contact_phone_ck/,
    );
  });
});
