// T-40: the pure allocation choices (BR-06, BR-10, BR-11, D-01).
import assert from 'node:assert/strict';
import { describe, test } from 'node:test';

import { chooseBay, chooseTechnician } from '../allocation.js';

const DAY = '2099-03-02'; // winter, so London time = UTC and the instants read plainly
const T1 = '6f1d1c1e-2b7a-4c55-9a1e-000000000001';
const T2 = '6f1d1c1e-2b7a-4c55-9a1e-000000000002';
const T3 = '6f1d1c1e-2b7a-4c55-9a1e-000000000003';

/** An interval on DAY from `time`, lasting `minutes`. */
function at(time, minutes = 60) {
  const startAt = new Date(`${DAY}T${time}:00Z`);
  return { startAt, endAt: new Date(startAt.getTime() + minutes * 60_000) };
}

const SLOT = at('10:00');
const busy = (bayNumber, technicianId, time, minutes = 60) => ({
  bayNumber,
  technicianId,
  ...at(time, minutes),
});

/** Inputs for chooseTechnician with nothing booked and a random source that must not be used. */
function technicianInput(overrides = {}) {
  return {
    technicianIds: [T1, T2, T3],
    bookings: [],
    unavailability: [],
    minutesByTechnician: new Map(),
    slot: SLOT,
    random: () => assert.fail('no tie, so the random source is not used'),
    ...overrides,
  };
}

describe('T-40 / BR-10: bay', () => {
  test('BR-10: the lowest-numbered free bay, whatever order the bays come in', () => {
    assert.equal(chooseBay([3, 1, 2], [], SLOT), 1);
  });

  test('BR-10: a bay busy during the slot is skipped; one busy just before is not', () => {
    const bookings = [busy(1, T1, '10:30'), busy(2, T2, '09:00')]; // 09:00–10:00 ends as the slot starts
    assert.equal(chooseBay([1, 2, 3], bookings, SLOT), 2);
  });

  test('BR-05: no free bay gives undefined', () => {
    assert.equal(chooseBay([1], [busy(1, T1, '09:30')], SLOT), undefined);
  });
});

describe('T-40 / BR-11: technician', () => {
  test('BR-11, D-01: the fewest booked minutes on the date wins', () => {
    const minutesByTechnician = new Map([
      [T1, 120],
      [T2, 60],
      [T3, 90],
    ]);
    assert.equal(chooseTechnician(technicianInput({ minutesByTechnician })), T2);
  });

  test('D-01: one 3-hour job is more work than two 1-hour jobs (minutes, not bookings)', () => {
    // T1 has one 180-minute booking, T2 two 60-minute ones: T2 has less work.
    const minutesByTechnician = new Map([
      [T1, 180],
      [T2, 120],
    ]);
    const input = technicianInput({ technicianIds: [T1, T2], minutesByTechnician });
    assert.equal(chooseTechnician(input), T2);
  });

  test('BR-11: a technician with no bookings that day counts as 0 minutes', () => {
    const minutesByTechnician = new Map([
      [T1, 60],
      [T2, 30],
    ]);
    assert.equal(chooseTechnician(technicianInput({ minutesByTechnician })), T3);
  });

  test('BR-11: a tie goes to the random source, the same value always giving the same pick', () => {
    const pick = (r, ids) =>
      chooseTechnician(technicianInput({ technicianIds: ids, random: () => r }));
    // Tied technicians are sorted by ID, so the input order does not matter.
    assert.equal(pick(0, [T3, T1, T2]), T1);
    assert.equal(pick(0.5, [T3, T1, T2]), T2);
    assert.equal(pick(0.99, [T2, T3, T1]), T3);
    assert.equal(pick(0.5, [T2, T1, T3]), pick(0.5, [T1, T3, T2]));
  });

  test('BR-11: only the tied technicians share the random draw', () => {
    const minutesByTechnician = new Map([[T1, 60]]); // T2 and T3 tie on 0
    const input = technicianInput({ minutesByTechnician, random: () => 0.99 });
    assert.equal(chooseTechnician(input), T3);
  });

  test('BR-06: a technician busy during the slot is never chosen, even with the least work', () => {
    const minutesByTechnician = new Map([
      [T1, 0],
      [T2, 300],
      [T3, 400],
    ]);
    const bookings = [busy(1, T1, '10:30', 30)];
    assert.equal(chooseTechnician(technicianInput({ bookings, minutesByTechnician })), T2);
  });

  test('BR-06: a technician with an unavailability window over the slot is never chosen', () => {
    const minutesByTechnician = new Map([
      [T2, 60],
      [T3, 120],
    ]);
    const unavailability = [{ technicianId: T1, ...at('08:00', 180) }];
    assert.equal(chooseTechnician(technicianInput({ unavailability, minutesByTechnician })), T2);
  });

  test('BR-05: nobody free gives undefined', () => {
    const bookings = [busy(1, T1, '10:00'), busy(2, T2, '10:00')];
    const input = technicianInput({ technicianIds: [T1, T2], bookings });
    assert.equal(chooseTechnician(input), undefined);
  });

  test('a random source outside [0, 1) is refused rather than picking past the list', () => {
    const input = technicianInput({ technicianIds: [T1, T2], random: () => 1 });
    assert.throws(() => chooseTechnician(input), RangeError);
  });
});
