// T-23.1, US-BK-17, W-36: Operating schedule validation.
import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import { ValidationError } from '../../../shared/errors.js';
import { validate } from '../../../shared/validate.js';
import { operatingHoursSchema } from '../validation.js';

// Create a valid schedule and override individual fields for each test.
function schedule(changes = {}) {
  return validate(operatingHoursSchema, {
    operatingWeekdays: ['1', '2', '3', '4', '5'],
    openingTime: '09:00',
    closingTime: '17:00',
    ...changes,
  });
}

describe('US-BK-17: operating days and hours', () => {
  // Verify that additional fields cannot modify unrelated settings.
  test('Accepts the weekday schedule and strips unrelated fields', () => {
    assert.deepEqual(schedule({ role: 'GARAGE_ADMIN', depositPercent: '99' }), {
      operatingWeekdays: [1, 2, 3, 4, 5],
      openingTime: '09:00',
      closingTime: '17:00',
    });
  });

  // EC-30: The minimum permitted opening duration is one hour.
  test('Accepts one checkbox and exactly one hour of opening time', () => {
    const result = schedule({ operatingWeekdays: '6', closingTime: '10:00' });

    assert.deepEqual(result.operatingWeekdays, [6]);
    assert.equal(result.closingTime, '10:00');
  });

  // CFG-02: Operating weekdays must be returned in ISO weekday order.
  test('Sorts non-consecutive weekdays into ISO order', () => {
    const result = schedule({ operatingWeekdays: ['7', '1', '4'] });

    assert.deepEqual(result.operatingWeekdays, [1, 4, 7]);
  });

  test('Accepts all seven days and a midnight opening', () => {
    const result = schedule({
      operatingWeekdays: ['1', '2', '3', '4', '5', '6', '7'],
      openingTime: '00:00',
      closingTime: '01:00',
    });

    assert.deepEqual(result.operatingWeekdays, [1, 2, 3, 4, 5, 6, 7]);
  });

  // Invalid schedules covering CFG-02, CFG-04, CFG-05, CFG-06 and EC-30.
  // Each entry contains a description, field name and invalid value.
  const invalid = [
    ['missing weekdays', 'operatingWeekdays', undefined],
    ['empty selection', 'operatingWeekdays', []],
    ['duplicate weekdays', 'operatingWeekdays', ['2', '2']],
    ['weekday zero', 'operatingWeekdays', '0'],
    ['weekday eight', 'operatingWeekdays', '8'],
    ['missing opening time', 'openingTime', undefined],
    ['missing closing time', 'closingTime', undefined],
    ['unformatted hour', 'openingTime', '9:00'],
    ['partial opening hour', 'openingTime', '09:30'],
    ['partial closing hour', 'closingTime', '17:45'],
    ['invalid hour', 'closingTime', '24:00'],
    ['equal times', 'closingTime', '09:00'],
    ['closing before opening', 'closingTime', '08:00'],
  ];

  // Verify each invalid submission produces a field-specific validation error.
  for (const [reason, field, value] of invalid) {
    test('Rejects ' + reason, () => {
      assert.throws(
        () => schedule({ [field]: value }),
        (error) => error instanceof ValidationError && Boolean(error.fields[field]),
      );
    });
  }
});
