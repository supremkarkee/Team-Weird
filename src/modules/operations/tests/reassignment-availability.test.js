// T-58.3, US-BK-12, BR-03, BR-35, BR-47, W-32, #96
// Verify technician availability and appointment overlap filtering.

import assert from 'node:assert/strict';
import { describe, test } from 'node:test';

import { filterAvailableTechnicians } from '../reassignment-availability.js';

const bookingId = '123e4567-e89b-42d3-a456-426614174000';

const technicianA = {
  id: '123e4567-e89b-42d3-a456-426614174001',
  fullName: 'Synthetic Technician A',
};

const technicianB = {
  id: '123e4567-e89b-42d3-a456-426614174002',
  fullName: 'Synthetic Technician B',
};

const technicianC = {
  id: '123e4567-e89b-42d3-a456-426614174003',
  fullName: 'Synthetic Technician C',
};

const technicians = [technicianA, technicianB, technicianC];

function time(value) {
  return `2027-01-12T${value}:00Z`;
}

function availability(overrides = {}) {
  return filterAvailableTechnicians({
    technicians,
    activeBookings: [],
    unavailability: [],
    bookingId,
    startAt: time('10:00'),
    endAt: time('11:00'),
    ...overrides,
  });
}

function existingBooking(start, end, technicianId = technicianA.id) {
  return {
    id: '123e4567-e89b-42d3-a456-426614174004',
    technicianId,
    startAt: time(start),
    endAt: time(end),
  };
}

function absence(start, end, technicianId = technicianA.id) {
  return {
    technicianId,
    startAt: time(start),
    endAt: time(end),
  };
}

describe('T-58.3 basic technician availability', () => {
  test('returns all technicians when there are no conflicts', () => {
    assert.deepEqual(availability(), technicians);
  });

  test('returns an empty list when no technicians are active', () => {
    assert.deepEqual(availability({ technicians: [] }), []);
  });

  test('preserves technician ordering', () => {
    const ordered = [technicianC, technicianA, technicianB];

    assert.deepEqual(availability({ technicians: ordered }), ordered);
  });

  test('returns only the supplied active technicians', () => {
    assert.deepEqual(availability({ technicians: [technicianB] }), [technicianB]);
  });
});

describe('T-58.3 overlapping booking detection', () => {
  const conflicts = [
    ['10:00', '11:00', 'identical appointment'],
    ['09:30', '10:30', 'overlap at the start'],
    ['10:30', '11:30', 'overlap at the end'],
    ['09:00', '12:00', 'fully surrounding appointment'],
    ['10:15', '10:45', 'fully contained appointment'],
    ['10:00', '10:30', 'matching start time'],
    ['10:30', '11:00', 'matching end time'],
    ['09:59', '10:01', 'one-minute overlap at the start'],
    ['10:59', '11:01', 'one-minute overlap at the end'],
  ];

  for (const [start, end, description] of conflicts) {
    test(`excludes technician with ${description}`, () => {
      const result = availability({
        activeBookings: [existingBooking(start, end)],
      });

      assert.deepEqual(result, [technicianB, technicianC]);
    });
  }
});

describe('T-58.3 non-overlapping and adjacent appointments', () => {
  const appointments = [
    ['08:00', '09:00', 'earlier appointment'],
    ['09:00', '10:00', 'appointment ending at requested start'],
    ['11:00', '12:00', 'appointment starting at requested end'],
    ['12:00', '13:00', 'later appointment'],
  ];

  for (const [start, end, description] of appointments) {
    test(`allows technician with ${description}`, () => {
      assert.deepEqual(
        availability({
          activeBookings: [existingBooking(start, end)],
        }),
        technicians,
      );
    });
  }
});

describe('T-58.3 technician unavailability', () => {
  test('excludes a technician absent for the entire appointment', () => {
    assert.deepEqual(
      availability({
        unavailability: [absence('09:00', '17:00')],
      }),
      [technicianB, technicianC],
    );
  });

  test('excludes a technician with partial absence at the start', () => {
    assert.deepEqual(
      availability({
        unavailability: [absence('09:30', '10:30')],
      }),
      [technicianB, technicianC],
    );
  });

  test('excludes a technician with partial absence at the end', () => {
    assert.deepEqual(
      availability({
        unavailability: [absence('10:30', '11:30')],
      }),
      [technicianB, technicianC],
    );
  });

  test('allows an absence ending at the requested start', () => {
    assert.deepEqual(
      availability({
        unavailability: [absence('09:00', '10:00')],
      }),
      technicians,
    );
  });

  test('allows an absence beginning at the requested end', () => {
    assert.deepEqual(
      availability({
        unavailability: [absence('11:00', '12:00')],
      }),
      technicians,
    );
  });

  test('excludes multiple unavailable technicians', () => {
    assert.deepEqual(
      availability({
        unavailability: [
          absence('09:00', '12:00', technicianA.id),
          absence('10:00', '11:00', technicianB.id),
        ],
      }),
      [technicianC],
    );
  });
});

describe('T-58.3 current booking exclusion', () => {
  test('ignores the booking currently being modified', () => {
    const currentBooking = {
      ...existingBooking('10:00', '11:00'),
      id: bookingId,
    };

    assert.deepEqual(availability({ activeBookings: [currentBooking] }), technicians);
  });

  test('still excludes conflicts from another booking', () => {
    const currentBooking = {
      ...existingBooking('10:00', '11:00'),
      id: bookingId,
    };

    assert.deepEqual(
      availability({
        activeBookings: [currentBooking, existingBooking('10:00', '11:00')],
      }),
      [technicianB, technicianC],
    );
  });

  test('current booking exclusion does not override an absence', () => {
    assert.deepEqual(
      availability({
        activeBookings: [
          {
            ...existingBooking('10:00', '11:00'),
            id: bookingId,
          },
        ],
        unavailability: [absence('09:00', '17:00')],
      }),
      [technicianB, technicianC],
    );
  });
});

describe('T-58.3 combined availability constraints', () => {
  test('combines booking conflicts and technician absences', () => {
    assert.deepEqual(
      availability({
        activeBookings: [existingBooking('10:00', '11:00', technicianA.id)],
        unavailability: [absence('09:00', '12:00', technicianB.id)],
      }),
      [technicianC],
    );
  });

  test('returns an empty list when all technicians are occupied', () => {
    assert.deepEqual(
      availability({
        activeBookings: [
          existingBooking('10:00', '11:00', technicianA.id),
          existingBooking('10:00', '11:00', technicianB.id),
          existingBooking('10:00', '11:00', technicianC.id),
        ],
      }),
      [],
    );
  });

  test('handles repeated overlapping absence records', () => {
    assert.deepEqual(
      availability({
        unavailability: [absence('09:00', '12:00'), absence('10:00', '13:00')],
      }),
      [technicianB, technicianC],
    );
  });

  test('excludes a technician occupied by a supplied active payment hold', () => {
    const hold = {
      ...existingBooking('10:00', '11:00'),
      status: 'PENDING_PAYMENT',
    };

    assert.deepEqual(availability({ activeBookings: [hold] }), [technicianB, technicianC]);
  });

  test('ignores conflicts belonging to unrelated technicians', () => {
    assert.deepEqual(
      availability({
        activeBookings: [existingBooking('10:00', '11:00', '123e4567-e89b-42d3-a456-426614174099')],
      }),
      technicians,
    );
  });
});

describe('T-58.3 invalid availability inputs', () => {
  for (const field of ['technicians', 'activeBookings', 'unavailability']) {
    test(`rejects invalid ${field} collection`, () => {
      assert.throws(() => availability({ [field]: null }), TypeError);
    });
  }

  test('rejects a missing booking identifier', () => {
    assert.throws(() => availability({ bookingId: undefined }), TypeError);
  });

  test('rejects a whitespace-only booking identifier', () => {
    assert.throws(() => availability({ bookingId: '   ' }), TypeError);
  });

  test('rejects an invalid start timestamp', () => {
    assert.throws(() => availability({ startAt: 'invalid' }), TypeError);
  });

  test('rejects an invalid end timestamp', () => {
    assert.throws(() => availability({ endAt: 'invalid' }), TypeError);
  });

  test('rejects a numeric timestamp', () => {
    assert.throws(() => availability({ startAt: 123 }), TypeError);
  });

  test('rejects an invalid Date object', () => {
    assert.throws(() => availability({ startAt: new Date('invalid') }), TypeError);
  });

  test('rejects a zero-duration appointment', () => {
    assert.throws(() => availability({ endAt: time('10:00') }), RangeError);
  });

  test('rejects an appointment ending before it starts', () => {
    assert.throws(() => availability({ endAt: time('09:00') }), RangeError);
  });

  test('rejects invalid timestamps in existing bookings', () => {
    assert.throws(
      () =>
        availability({
          activeBookings: [
            {
              ...existingBooking('10:00', '11:00'),
              startAt: 'invalid',
            },
          ],
        }),
      TypeError,
    );
  });

  test('rejects an invalid unavailability interval', () => {
    assert.throws(
      () =>
        availability({
          unavailability: [absence('12:00', '09:00')],
        }),
      RangeError,
    );
  });
});

describe('T-58.3 data minimisation and input integrity', () => {
  test('returns only technician identifiers and full names', () => {
    const result = availability({
      technicians: [
        {
          ...technicianA,
          email: 'private@example.test',
          passwordHash: 'SYNTHETIC_PRIVATE_HASH',
          role: 'TECHNICIAN',
          phoneNumber: 'SYNTHETIC_PHONE',
        },
      ],
    });

    assert.deepEqual(result, [technicianA]);
    assert.deepEqual(Object.keys(result[0]).sort(), ['fullName', 'id']);
  });

  test('does not mutate the original technician records', () => {
    const original = structuredClone(technicians);

    availability({
      activeBookings: [existingBooking('10:00', '11:00')],
    });

    assert.deepEqual(technicians, original);
  });

  test('returns independent technician objects', () => {
    const result = availability();

    assert.notStrictEqual(result[0], technicianA);
  });

  test('accepts valid JavaScript Date objects', () => {
    assert.deepEqual(
      availability({
        startAt: new Date(time('10:00')),
        endAt: new Date(time('11:00')),
      }),
      technicians,
    );
  });

  test('compares equivalent instants with different UTC offsets', () => {
    assert.deepEqual(
      availability({
        activeBookings: [
          {
            ...existingBooking('10:00', '11:00'),
            startAt: '2027-01-12T11:00:00+01:00',
            endAt: '2027-01-12T12:00:00+01:00',
          },
        ],
      }),
      [technicianB, technicianC],
    );
  });
});
