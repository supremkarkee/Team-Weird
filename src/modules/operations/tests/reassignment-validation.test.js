// T-58.3, US-BK-12, W-32, #96
// Validate booking reassignment and rescheduling inputs.

import assert from 'node:assert/strict';
import { describe, test } from 'node:test';

import {
  bookingIdSchema,
  reassignmentSchema,
  appointmentSchema,
  reschedulingSchema,
} from '../reassignment-validation.js';

const bookingId = '123e4567-e89b-42d3-a456-426614174000';
const technicianId = '987e6543-e21b-42d3-a456-426614174001';

const validReassignment = {
  technicianId,
  reason: 'Original technician is unavailable.',
};

const validAppointment = {
  day: '2027-01-12',
  time: '10:00',
};

const validRescheduling = {
  ...validReassignment,
  ...validAppointment,
};

describe('T-58.3 booking identifier validation', () => {
  test('accepts a valid booking UUID', () => {
    assert.deepEqual(bookingIdSchema.parse({ bookingId }), {
      bookingId,
    });
  });

  test('rejects a missing booking identifier', () => {
    assert.equal(bookingIdSchema.safeParse({}).success, false);
  });

  test('rejects an invalid booking identifier', () => {
    assert.equal(bookingIdSchema.safeParse({ bookingId: 'invalid' }).success, false);
  });

  test('rejects a numeric booking identifier', () => {
    assert.equal(bookingIdSchema.safeParse({ bookingId: 123 }).success, false);
  });

  test('rejects an array of booking identifiers', () => {
    assert.equal(bookingIdSchema.safeParse({ bookingId: [bookingId] }).success, false);
  });
});

describe('T-58.3 technician reassignment validation', () => {
  test('accepts a valid reassignment request', () => {
    assert.deepEqual(reassignmentSchema.parse(validReassignment), validReassignment);
  });

  test('rejects a missing technician identifier', () => {
    assert.equal(reassignmentSchema.safeParse({ reason: 'Unavailable' }).success, false);
  });

  test('rejects a malformed technician identifier', () => {
    assert.equal(
      reassignmentSchema.safeParse({
        ...validReassignment,
        technicianId: 'invalid-technician',
      }).success,
      false,
    );
  });

  test('rejects duplicate technician form values', () => {
    assert.equal(
      reassignmentSchema.safeParse({
        ...validReassignment,
        technicianId: [technicianId, technicianId],
      }).success,
      false,
    );
  });

  test('rejects an object as a technician identifier', () => {
    assert.equal(
      reassignmentSchema.safeParse({
        ...validReassignment,
        technicianId: { id: technicianId },
      }).success,
      false,
    );
  });
});

describe('T-58.3 administrator reason validation', () => {
  test('rejects a missing reason', () => {
    assert.equal(reassignmentSchema.safeParse({ technicianId }).success, false);
  });

  test('rejects an empty reason', () => {
    assert.equal(
      reassignmentSchema.safeParse({
        technicianId,
        reason: '',
      }).success,
      false,
    );
  });

  test('rejects a whitespace-only reason', () => {
    assert.equal(
      reassignmentSchema.safeParse({
        technicianId,
        reason: '   ',
      }).success,
      false,
    );
  });

  test('trims surrounding whitespace from a reason', () => {
    const result = reassignmentSchema.parse({
      technicianId,
      reason: '  Technician unavailable.  ',
    });

    assert.equal(result.reason, 'Technician unavailable.');
  });

  test('accepts a one-character reason', () => {
    assert.equal(
      reassignmentSchema.safeParse({
        technicianId,
        reason: 'A',
      }).success,
      true,
    );
  });

  test('accepts a reason containing exactly 500 characters', () => {
    assert.equal(
      reassignmentSchema.safeParse({
        technicianId,
        reason: 'A'.repeat(500),
      }).success,
      true,
    );
  });

  test('rejects a reason exceeding 500 characters', () => {
    assert.equal(
      reassignmentSchema.safeParse({
        technicianId,
        reason: 'A'.repeat(501),
      }).success,
      false,
    );
  });

  test('rejects a non-string reason', () => {
    assert.equal(
      reassignmentSchema.safeParse({
        technicianId,
        reason: 123,
      }).success,
      false,
    );
  });
});

describe('T-58.3 appointment date validation', () => {
  test('accepts a valid calendar date', () => {
    assert.equal(appointmentSchema.safeParse(validAppointment).success, true);
  });

  test('accepts a valid leap-year date', () => {
    assert.equal(
      appointmentSchema.safeParse({
        ...validAppointment,
        day: '2028-02-29',
      }).success,
      true,
    );
  });

  for (const day of [
    '2027-02-29',
    '2027-04-31',
    '2027-13-01',
    '2027-00-01',
    '0000-01-01',
    '12/01/2027',
    '2027-1-2',
    '',
  ]) {
    test(`rejects invalid appointment date "${day}"`, () => {
      assert.equal(
        appointmentSchema.safeParse({
          ...validAppointment,
          day,
        }).success,
        false,
      );
    });
  }

  test('rejects a missing appointment date', () => {
    assert.equal(appointmentSchema.safeParse({ time: '10:00' }).success, false);
  });
});

describe('T-58.3 hourly appointment validation', () => {
  for (const time of ['00:00', '09:00', '12:00', '17:00', '23:00']) {
    test(`accepts correctly formatted hourly time "${time}"`, () => {
      assert.equal(
        appointmentSchema.safeParse({
          ...validAppointment,
          time,
        }).success,
        true,
      );
    });
  }

  for (const time of [
    '09:15',
    '10:30',
    '11:45',
    '24:00',
    '25:00',
    '9:00',
    '10:00:00',
    'invalid',
    '',
  ]) {
    test(`rejects invalid appointment time "${time}"`, () => {
      assert.equal(
        appointmentSchema.safeParse({
          ...validAppointment,
          time,
        }).success,
        false,
      );
    });
  }

  test('rejects a missing appointment time', () => {
    assert.equal(appointmentSchema.safeParse({ day: '2027-01-12' }).success, false);
  });
});

describe('T-58.3 rescheduling validation', () => {
  test('accepts a complete rescheduling request', () => {
    assert.deepEqual(reschedulingSchema.parse(validRescheduling), validRescheduling);
  });

  for (const field of ['technicianId', 'reason', 'day', 'time']) {
    test(`rejects rescheduling without ${field}`, () => {
      const input = { ...validRescheduling };
      delete input[field];

      assert.equal(reschedulingSchema.safeParse(input).success, false);
    });
  }

  test('rejects rescheduling with a blank reason', () => {
    assert.equal(
      reschedulingSchema.safeParse({
        ...validRescheduling,
        reason: '   ',
      }).success,
      false,
    );
  });

  test('rejects rescheduling with a non-hourly appointment', () => {
    assert.equal(
      reschedulingSchema.safeParse({
        ...validRescheduling,
        time: '10:30',
      }).success,
      false,
    );
  });
});

describe('T-58.3 unexpected field protection', () => {
  test('removes unexpected reassignment fields', () => {
    const result = reassignmentSchema.parse({
      ...validReassignment,
      actorId: bookingId,
      role: 'GARAGE_ADMIN',
      status: 'CONFIRMED',
      bayId: bookingId,
    });

    assert.deepEqual(result, validReassignment);
  });

  test('removes unexpected rescheduling fields', () => {
    const result = reschedulingSchema.parse({
      ...validRescheduling,
      actorId: bookingId,
      role: 'SUPER_ADMIN',
      bookingId,
      bayId: bookingId,
      status: 'CONFIRMED',
      startAt: '2027-01-12T10:00:00Z',
      action: 'override',
    });

    assert.deepEqual(result, validRescheduling);
  });

  test('removes unexpected booking parameter fields', () => {
    const result = bookingIdSchema.parse({
      bookingId,
      role: 'GARAGE_ADMIN',
      isAdmin: true,
    });

    assert.deepEqual(result, { bookingId });
  });
});
