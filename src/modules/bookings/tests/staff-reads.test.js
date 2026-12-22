// T-98: bookings.find and bookings.get for the garage admin's screens (US-GAD-01; W-28,
// W-29, W-30, W-31; BR-36), through the public bookings interface, against real
// PostgreSQL in a schema of this file's own.
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { after, before, beforeEach, describe, test } from 'node:test';

import { createOwnSchema } from './helpers/own-schema.js';

const TABLES = ['booking', 'vehicle'];
const own = await createOwnSchema('t98_reads', TABLES);

const { pool } = await import('../../../shared/db.js');
const bookings = await import('../index.js');
const { ForbiddenError, NotFoundError, ValidationError } =
  await import('../../../shared/errors.js');

const GARAGE_ADMIN = Object.freeze({ id: randomUUID(), role: 'GARAGE_ADMIN' });
const NOT_ADMINS = [
  { id: randomUUID(), role: 'CUSTOMER' },
  { id: randomUUID(), role: 'TECHNICIAN' },
  { id: randomUUID(), role: 'TECH_ADMIN' },
  { id: randomUUID(), role: 'SUPER_ADMIN' },
  { role: 'GARAGE_ADMIN' },
  undefined,
];
const T1 = randomUUID();
const T2 = randomUUID();

before(async () => {
  const { rows } = await pool.query(`SELECT current_setting('search_path') AS path`);
  assert.equal(rows[0].path, own.schema);
});

after(async () => {
  await pool.end();
  await own.drop();
});

beforeEach(() => pool.query(`TRUNCATE ${TABLES.join(', ')}`));

/**
 * A customer booking (or, with `adminNote`, one of the garage's own, BR-46) at `time`
 * UTC on `day`, for an hour.
 */
async function book({
  day = '2099-01-05',
  time = '09:00',
  status = 'CONFIRMED',
  technician = T1,
  bay = 1,
  registration = 'AB12CDE',
  vehicleId = randomUUID(),
  adminNote,
}) {
  const id = randomUUID();
  const customer = adminNote ? null : randomUUID();
  await pool.query(
    `INSERT INTO booking (id, customer_id, vehicle_id, created_by, admin_note, service_type_id,
       service_name_snapshot, duration_minutes_snapshot, price_pence_snapshot, deposit_pence,
       balance_pence, registration_snapshot, day, start_at, end_at, bay_number, technician_id,
       status, balance_status)
     VALUES ($1, $2, $3, $4, $5, $6, 'Full service', 60, 6000, 600, 5400, $7, $8,
       ($8::date + $9::time) AT TIME ZONE 'UTC',
       ($8::date + $9::time) AT TIME ZONE 'UTC' + interval '1 hour', $10, $11, $12, 'DEPOSIT_PAID')`,
    [
      id,
      customer,
      adminNote ? null : vehicleId,
      customer ?? GARAGE_ADMIN.id,
      adminNote ?? null,
      randomUUID(),
      adminNote ? null : registration,
      day,
      time,
      bay,
      technician,
      status,
    ],
  );
  return id;
}

const ids = (list) => list.map((b) => b.id);

/** A vehicle row, as vehicles keeps it; `archived` sets archived_at (US-VEH-03 AC2). */
async function vehicle({ archived = false, registration = 'AB12CDE' } = {}) {
  const id = randomUUID();
  await pool.query(
    `INSERT INTO vehicle (id, owner_id, registration_number, make, model, manufacture_year,
       fuel_type, transmission, last_known_mileage, vin, archived_at)
     VALUES ($1, $2, $3, 'Ford', 'Focus', 2019, 'PETROL', 'MANUAL', 42000,
       'WF0AXXGCDA1234567', CASE WHEN $4 THEN now() END)`,
    [id, randomUUID(), registration, archived],
  );
  return id;
}

describe('T-98 / US-GAD-01 AC1: bookings.find', () => {
  test('US-GAD-01 AC1: each result has date, time, service, technician, bay, status and balance status', async () => {
    const id = await book({});
    const [found] = await bookings.find({}, GARAGE_ADMIN);
    assert.deepEqual(found, {
      id,
      day: '2099-01-05',
      startAt: '2099-01-05T09:00:00.000Z',
      endAt: '2099-01-05T10:00:00.000Z',
      serviceNameSnapshot: 'Full service',
      technicianId: T1,
      bayNumber: 1,
      status: 'CONFIRMED',
      balanceStatus: 'DEPOSIT_PAID',
      registrationSnapshot: 'AB12CDE',
    });
  });

  test('BR-36: flagged bookings first, then soonest start first, whatever the order added', async () => {
    const later = await book({ day: '2099-01-07', bay: 1 });
    const flaggedLate = await book({ day: '2099-01-09', status: 'REASSIGNMENT_REQUIRED', bay: 2 });
    const soonest = await book({ day: '2099-01-05', bay: 1 });
    const flaggedSoon = await book({ day: '2099-01-06', status: 'REASSIGNMENT_REQUIRED', bay: 2 });
    const done = await book({ day: '2099-01-04', status: 'COMPLETED', bay: 3 });
    assert.deepEqual(ids(await bookings.find({}, GARAGE_ADMIN)), [
      flaggedSoon,
      flaggedLate,
      done,
      soonest,
      later,
    ]);
  });

  test('US-GAD-01 AC1: a date range, inclusive at both ends', async () => {
    await book({ day: '2099-01-04', bay: 1 });
    const first = await book({ day: '2099-01-05', bay: 1 });
    const last = await book({ day: '2099-01-07', bay: 1 });
    await book({ day: '2099-01-08', bay: 1 });
    assert.deepEqual(
      ids(await bookings.find({ fromDay: '2099-01-05', toDay: '2099-01-07' }, GARAGE_ADMIN)),
      [first, last],
    );
    assert.equal((await bookings.find({ fromDay: '2099-01-08' }, GARAGE_ADMIN)).length, 1);
    assert.equal((await bookings.find({ toDay: '2099-01-04' }, GARAGE_ADMIN)).length, 1);
  });

  test('US-GAD-01 AC1: by status', async () => {
    await book({ bay: 1 });
    const expired = await book({ status: 'EXPIRED', bay: 2 });
    assert.deepEqual(ids(await bookings.find({ status: 'EXPIRED' }, GARAGE_ADMIN)), [expired]);
  });

  test('US-GAD-01 AC1: by technician', async () => {
    await book({ technician: T1, bay: 1 });
    const theirs = await book({ technician: T2, bay: 2 });
    assert.deepEqual(ids(await bookings.find({ technicianId: T2 }, GARAGE_ADMIN)), [theirs]);
  });

  test('US-GAD-01 AC1: by bay', async () => {
    await book({ bay: 1, technician: T1 });
    const bay2 = await book({ bay: 2, technician: T2 });
    assert.deepEqual(ids(await bookings.find({ bayNumber: 2 }, GARAGE_ADMIN)), [bay2]);
  });

  test('US-GAD-01 AC1: by registration, written any way (ab12 cde finds AB12CDE)', async () => {
    const mine = await book({ registration: 'AB12CDE', bay: 1 });
    await book({ registration: 'XY34ZZZ', bay: 2, technician: T2 });
    await book({ adminNote: 'Ramp service', bay: 3, technician: randomUUID() });
    for (const typed of ['AB12CDE', 'ab12 cde', '  Ab12Cde ']) {
      assert.deepEqual(
        ids(await bookings.find({ registrationNumber: typed }, GARAGE_ADMIN)),
        [mine],
        typed,
      );
    }
    assert.deepEqual(await bookings.find({ registrationNumber: 'AB12' }, GARAGE_ADMIN), []);
  });

  test('US-GAD-01 AC1: filters combine with AND', async () => {
    const match = await book({ day: '2099-01-06', technician: T2, bay: 2, status: 'CONFIRMED' });
    await book({ day: '2099-01-06', technician: T1, bay: 1, status: 'CONFIRMED' });
    await book({ day: '2099-01-09', technician: T2, bay: 2, status: 'CONFIRMED' });
    await book({ day: '2099-01-06', technician: T2, bay: 3, time: '12:00', status: 'COMPLETED' });
    assert.deepEqual(
      ids(
        await bookings.find(
          { fromDay: '2099-01-06', toDay: '2099-01-06', technicianId: T2, status: 'CONFIRMED' },
          GARAGE_ADMIN,
        ),
      ),
      [match],
    );
  });

  test('W-30 empty state: nothing matches, an empty list', async () => {
    await book({});
    assert.deepEqual(await bookings.find({ status: 'NO_SHOW' }, GARAGE_ADMIN), []);
  });

  test('US-GAD-01 AC3, NFR-SEC-02 [Sec]: search text is a parameter, never part of the query', async () => {
    await book({});
    await assert.rejects(
      bookings.find({ registrationNumber: "' OR '1'='1" }, GARAGE_ADMIN),
      ValidationError,
    );
    await assert.rejects(
      bookings.find({ status: "CONFIRMED' OR '1'='1" }, GARAGE_ADMIN),
      ValidationError,
    );
    // A string that passes the registration rule still only ever matches as a value.
    assert.deepEqual(await bookings.find({ registrationNumber: 'OR11' }, GARAGE_ADMIN), []);
    const { rows } = await pool.query('SELECT count(*)::int AS n FROM booking');
    assert.equal(rows[0].n, 1);
  });

  test('a bad or unknown filter is refused, naming it (400)', async () => {
    const cases = [
      [{ fromDay: '2099-02-30' }, 'fromDay'],
      [{ toDay: '05/01/2099' }, 'toDay'],
      [{ fromDay: '2099-01-07', toDay: '2099-01-05' }, 'toDay'],
      [{ status: 'confirmed' }, 'status'],
      [{ technicianId: 'T1' }, 'technicianId'],
      [{ bayNumber: 0 }, 'bayNumber'],
      [{ bayNumber: '2' }, 'bayNumber'],
      [{ bayNumber: 1.5 }, 'bayNumber'],
      [{ customerId: randomUUID() }, '_form'],
      [{ orderBy: 'start_at; DROP TABLE booking' }, '_form'],
    ];
    for (const [filters, field] of cases) {
      await assert.rejects(bookings.find(filters, GARAGE_ADMIN), (e) => {
        assert.ok(e instanceof ValidationError, JSON.stringify(filters));
        assert.ok(e.fields[field], `${JSON.stringify(filters)} names ${field}`);
        return true;
      });
    }
  });

  test('MS-BK-09 [Sec]: garage admin only (403)', async () => {
    await book({});
    for (const actor of NOT_ADMINS) {
      await assert.rejects(bookings.find({}, actor), ForbiddenError);
    }
  });

  test('US-GAD-01 [Sec]: no customer, note or money columns in a result', async () => {
    await book({});
    await book({ adminNote: 'Collect parts for customer Jane', bay: 2, technician: T2 });
    const shown = JSON.stringify(await bookings.find({}, GARAGE_ADMIN));
    assert.equal(shown.includes('Jane'), false);
    for (const key of ['customerId', 'vehicleId', 'adminNote', 'pricePence', 'depositPence']) {
      assert.equal(shown.includes(`"${key}"`), false, key);
    }
  });
});

describe('T-98 / US-GAD-01 AC2: bookings.get', () => {
  test('US-GAD-01 AC2: a customer booking with its vehicle’s details, and no note', async () => {
    const car = await vehicle();
    const id = await book({ vehicleId: car });
    const detail = await bookings.get(id, GARAGE_ADMIN);
    assert.equal(detail.id, id);
    assert.equal(detail.status, 'CONFIRMED');
    assert.equal(detail.startAt, '2099-01-05T09:00:00.000Z');
    assert.deepEqual(detail.vehicle, {
      id: car,
      registrationNumber: 'AB12CDE',
      make: 'Ford',
      model: 'Focus',
      manufactureYear: 2019,
      fuelType: 'PETROL',
      transmission: 'MANUAL',
      mileage: 42000,
      vin: 'WF0AXXGCDA1234567',
    });
    assert.equal(detail.adminNote, null);
  });

  test('US-GAD-01 AC2: a vehicle archived since is still shown on its booking', async () => {
    const car = await vehicle({ archived: true });
    const id = await book({ vehicleId: car, status: 'COMPLETED' });
    assert.equal((await bookings.get(id, GARAGE_ADMIN)).vehicle.id, car);
  });

  test('US-GAD-01 AC2, BR-46: the garage’s own booking shows its note and no vehicle', async () => {
    const id = await book({ adminNote: 'Courtesy car service' });
    const detail = await bookings.get(id, GARAGE_ADMIN);
    assert.equal(detail.adminNote, 'Courtesy car service');
    assert.equal(detail.vehicle, null);
    assert.equal(detail.registrationSnapshot, null);
  });

  test('an unknown booking, or a malformed ID, is not found (404)', async () => {
    await assert.rejects(bookings.get(randomUUID(), GARAGE_ADMIN), NotFoundError);
    await assert.rejects(bookings.get("1' OR '1'='1", GARAGE_ADMIN), NotFoundError);
    await assert.rejects(bookings.get(undefined, GARAGE_ADMIN), NotFoundError);
  });

  test('MS-BK-09 [Sec]: garage admin only (403)', async () => {
    const id = await book({ vehicleId: await vehicle() });
    for (const actor of NOT_ADMINS) {
      await assert.rejects(bookings.get(id, actor), ForbiddenError);
    }
  });

  test('US-GAD-01 [Sec]: no customer contact, money or owner fields in the details', async () => {
    const id = await book({ vehicleId: await vehicle() });
    const shown = JSON.stringify(await bookings.get(id, GARAGE_ADMIN));
    for (const key of ['customerId', 'ownerId', 'email', 'phone', 'pricePence', 'depositPence']) {
      assert.equal(shown.includes(`"${key}"`), false, key);
    }
  });
});
