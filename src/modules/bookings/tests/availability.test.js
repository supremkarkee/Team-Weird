// T-25, US-BK-01: the pure availability check (BR-03, BR-05, BR-06, BR-09).
import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import { availableSlots, overlaps, startTimes } from '../availability.js';

const DAY = '2099-03-02'; // winter, so London time = UTC and the instants read plainly
const T1 = '6f1d1c1e-2b7a-4c55-9a1e-000000000001';
const T2 = '6f1d1c1e-2b7a-4c55-9a1e-000000000002';

/** An interval on `day` from `time`, lasting `minutes`. */
function at(day, time, minutes = 60) {
  const startAt = new Date(`${day}T${time}:00Z`);
  return { startAt, endAt: new Date(startAt.getTime() + minutes * 60_000) };
}

/** A candidate slot, as step 2 will produce them. */
const slot = (day, time, minutes = 60) => ({ day, time, ...at(day, time, minutes) });

/** Candidates for one day, one per listed start time. */
const slots = (day, times, minutes = 60) => times.map((time) => slot(day, time, minutes));

const booking = (bayNumber, technicianId, day, time, minutes = 60) => ({
  bayNumber,
  technicianId,
  ...at(day, time, minutes),
});

const away = (technicianId, day, time, minutes) => ({ technicianId, ...at(day, time, minutes) });

/** The times available on DAY. */
function timesOn(input, day = DAY) {
  return availableSlots(input).find((d) => d.day === day)?.times;
}

describe('T-25 / BR-03: overlaps', () => {
  test('back-to-back intervals do not overlap', () => {
    assert.equal(overlaps(at(DAY, '10:00'), at(DAY, '11:00')), false);
    assert.equal(overlaps(at(DAY, '11:00'), at(DAY, '10:00')), false);
  });

  test('any shared minute is an overlap', () => {
    assert.equal(overlaps(at(DAY, '10:00', 120), at(DAY, '11:00')), true);
    assert.equal(overlaps(at(DAY, '10:30', 30), at(DAY, '10:00', 120)), true);
  });
});

describe('T-25 / BR-05, BR-06: availableSlots', () => {
  const base = {
    candidates: slots(DAY, ['09:00', '10:00', '11:00']),
    bayNumbers: [1],
    technicianIds: [T1],
    bookings: [],
    unavailability: [],
  };

  test('with nothing booked every candidate is free', () => {
    assert.deepEqual(timesOn(base), ['09:00', '10:00', '11:00']);
  });

  test('a booking blocks only its own slot (BR-03 boundary)', () => {
    const input = { ...base, bookings: [booking(1, T1, DAY, '10:00')] };
    assert.deepEqual(timesOn(input), ['09:00', '11:00']);
  });

  test('BR-05: every bay booked means no slot, even with a technician free', () => {
    const input = {
      ...base,
      technicianIds: [T1, T2],
      bookings: [booking(1, T1, DAY, '10:00')],
    };
    assert.deepEqual(timesOn(input), ['09:00', '11:00']);
  });

  test('BR-06: every technician busy means no slot, even with a bay free', () => {
    const input = {
      ...base,
      bayNumbers: [1, 2],
      technicianIds: [T1, T2],
      bookings: [booking(1, T1, DAY, '10:00')],
      unavailability: [away(T2, DAY, '10:00', 60)],
    };
    assert.deepEqual(timesOn(input), ['09:00', '11:00']);
  });

  test('a second bay and technician keep a slot open', () => {
    const input = {
      ...base,
      bayNumbers: [1, 2],
      technicianIds: [T1, T2],
      bookings: [booking(1, T1, DAY, '10:00')],
    };
    assert.deepEqual(timesOn(input), ['09:00', '10:00', '11:00']);
  });

  test('BR-06: unavailability overlapping part of a slot blocks it', () => {
    const input = { ...base, unavailability: [away(T1, DAY, '10:30', 15)] };
    assert.deepEqual(timesOn(input), ['09:00', '11:00']);
  });

  test('a 120-minute service is blocked by a booking in its second hour', () => {
    const input = {
      ...base,
      candidates: slots(DAY, ['09:00', '10:00', '11:00'], 120),
      bookings: [booking(1, T1, DAY, '11:00')],
    };
    // 09:00–11:00 fits; 10:00–12:00 and 11:00–13:00 hit the 11:00 booking.
    assert.deepEqual(timesOn(input), ['09:00']);
  });

  test('bookings on another day do not matter', () => {
    const input = { ...base, bookings: [booking(1, T1, '2099-03-03', '10:00')] };
    assert.deepEqual(timesOn(input), ['09:00', '10:00', '11:00']);
  });

  test('no technicians or no bays means nothing is free', () => {
    assert.deepEqual(timesOn({ ...base, technicianIds: [] }), []);
    assert.deepEqual(timesOn({ ...base, bayNumbers: [] }), []);
  });

  test('a full day is still listed, with no times (W-12 greys it out)', () => {
    const input = {
      ...base,
      candidates: [...slots(DAY, ['10:00']), ...slots('2099-03-03', ['10:00'])],
      bookings: [booking(1, T1, DAY, '10:00')],
    };
    assert.deepEqual(availableSlots(input), [
      { day: DAY, times: [] },
      { day: '2099-03-03', times: ['10:00'] },
    ]);
  });

  test('days come back in candidate order', () => {
    const input = {
      ...base,
      candidates: [...slots('2099-03-03', ['09:00']), ...slots(DAY, ['09:00'])],
    };
    assert.deepEqual(
      availableSlots(input).map((d) => d.day),
      ['2099-03-03', DAY],
    );
  });

  test('US-BK-01 AC3 [Sec] / BR-09: the result holds only dates and start times', () => {
    const input = {
      ...base,
      bayNumbers: [7, 8],
      technicianIds: [T1, T2],
      bookings: [booking(7, T1, DAY, '10:00')],
    };
    const result = availableSlots(input);
    for (const entry of result) {
      assert.deepEqual(Object.keys(entry).sort(), ['day', 'times']);
      for (const time of entry.times) assert.match(time, /^\d{2}:\d{2}$/);
    }
    const text = JSON.stringify(result);
    assert.equal(text.includes(T1) || text.includes(T2), false, 'no technician IDs');
    assert.doesNotMatch(text, /bay|technician|startAt|endAt/i);
  });
});

describe('T-25 / BR-02, CFG-06: startTimes', () => {
  test('a 60-minute service can start every hour until an hour before closing', () => {
    assert.deepEqual(
      startTimes({ openingTime: '09:00', closingTime: '17:00', durationMinutes: 60 }),
      ['09:00', '10:00', '11:00', '12:00', '13:00', '14:00', '15:00', '16:00'],
    );
  });

  test('a 180-minute service must end by closing', () => {
    assert.deepEqual(
      startTimes({ openingTime: '09:00', closingTime: '17:00', durationMinutes: 180 }),
      ['09:00', '10:00', '11:00', '12:00', '13:00', '14:00'],
    );
  });

  test('a service longer than the day has no start times', () => {
    assert.deepEqual(
      startTimes({ openingTime: '09:00', closingTime: '11:00', durationMinutes: 180 }),
      [],
    );
  });

  test('a service that exactly fills the day has one start time', () => {
    assert.deepEqual(
      startTimes({ openingTime: '08:00', closingTime: '10:00', durationMinutes: 120 }),
      ['08:00'],
    );
  });
});
