// T-25, US-BK-01: the booking window and candidate slots (BR-01, BR-02, BR-45,
// CFG-01, CFG-07), run against the database because PostgreSQL does the date and
// time-zone work. Read-only: no rows are written.
import assert from 'node:assert/strict';
import { after, before, describe, test } from 'node:test';

import { closePool, pool } from '../../../shared/db.js';
import { bookingWindow, candidateSlots } from '../repository.js';

before(async () => {
  const { rows } = await pool.query('SELECT current_database() AS name');
  assert.equal(rows[0].name, 'garage_test', 'Booking tests require the garage_test database');
});

after(() => closePool());

const LONDON = 'Europe/London';
const WEEKDAYS = [1, 2, 3, 4, 5];

describe('T-25 / CFG-07, BR-45: bookingWindow', () => {
  test('runs from tomorrow to today + horizon, by the database clock in garage time', async () => {
    const { rows } = await pool.query(
      `SELECT to_char((now() AT TIME ZONE $1)::date + 1, 'YYYY-MM-DD') AS tomorrow,
              to_char((now() AT TIME ZONE $1)::date + 60, 'YYYY-MM-DD') AS last`,
      [LONDON],
    );
    assert.deepEqual(await bookingWindow({ timeZone: LONDON, horizonDays: 60 }), {
      fromDay: rows[0].tomorrow,
      toDay: rows[0].last,
    });
  });
});

describe('T-25 / BR-01, BR-02: candidateSlots', () => {
  const week = {
    timeZone: LONDON,
    fromDay: '2099-03-02', // a Monday
    toDay: '2099-03-08', // the Sunday after
    operatingWeekdays: WEEKDAYS,
    closedDays: [],
    startTimes: ['09:00', '10:00'],
    durationMinutes: 60,
  };

  test('weekdays only, every start time, earliest first', async () => {
    const slots = await candidateSlots(week);
    assert.deepEqual(
      slots.map((s) => `${s.day} ${s.time}`),
      [
        '2099-03-02 09:00',
        '2099-03-02 10:00',
        '2099-03-03 09:00',
        '2099-03-03 10:00',
        '2099-03-04 09:00',
        '2099-03-04 10:00',
        '2099-03-05 09:00',
        '2099-03-05 10:00',
        '2099-03-06 09:00',
        '2099-03-06 10:00',
      ],
    );
  });

  test('a closed day has no slots (BR-01, CFG-03)', async () => {
    const slots = await candidateSlots({ ...week, closedDays: ['2099-03-04'] });
    assert.equal(
      slots.some((s) => s.day === '2099-03-04'),
      false,
    );
    assert.equal(slots.length, 8);
  });

  test('other operating days are respected', async () => {
    const slots = await candidateSlots({ ...week, operatingWeekdays: [6] });
    assert.deepEqual([...new Set(slots.map((s) => s.day))], ['2099-03-07']);
  });

  test('start and end are exact instants for the service length', async () => {
    const [first] = await candidateSlots({ ...week, durationMinutes: 120 });
    assert.equal(first.startAt.toISOString(), '2099-03-02T09:00:00.000Z'); // winter: London = UTC
    assert.equal(first.endAt.toISOString(), '2099-03-02T11:00:00.000Z');
  });

  test('CFG-01: times are London time, so summer slots are an hour earlier in UTC', async () => {
    const [first] = await candidateSlots({ ...week, fromDay: '2099-07-13', toDay: '2099-07-13' });
    assert.equal(first.time, '09:00');
    assert.equal(first.startAt.toISOString(), '2099-07-13T08:00:00.000Z');
  });

  test('no start times or no operating days means no slots', async () => {
    assert.deepEqual(await candidateSlots({ ...week, startTimes: [] }), []);
    assert.deepEqual(await candidateSlots({ ...week, operatingWeekdays: [] }), []);
  });
});
