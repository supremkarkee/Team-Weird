import assert from 'node:assert/strict';
import { test } from 'node:test';
import { ValidationError } from '../../../shared/errors.js';
import { validate } from '../../../shared/validate.js';
import { bookingSettingsSchema } from '../booking-settings-validation.js';

const form = {
  depositPercent: '10',
  maxActiveBookings: '2',
  maxCheckoutHolds: '1',
  noShowGraceMinutes: '30',
};

const expected = {
  depositPercent: 10,
  maxActiveBookings: 2,
  maxCheckoutHolds: 1,
  noShowGraceMinutes: 30,
};

function parse(input) {
  return validate(bookingSettingsSchema, input);
}

function expectErrors(input, fields) {
  assert.throws(
    () => parse(input),
    (error) => {
      assert.ok(error instanceof ValidationError);
      assert.equal(error.status, 400);
      assert.deepEqual(Object.keys(error.fields).sort(), [...fields].sort());
      for (const field of fields) {
        assert.match(error.fields[field], /\S/);
      }
      return true;
    },
  );
}

test('Converts staff form values to integers and trims whitespace', () => {
  assert.deepEqual(parse({ ...form, depositPercent: ' 10 ' }), expected);
});

test('Accepts integer inputs without conversion errors', () => {
  assert.deepEqual(parse(expected), expected);
});

test('NFR-SEC-02: strips identity, audit and unrelated settings fields', () => {
  assert.deepEqual(
    parse({
      ...form,
      updated_by: 'forged',
      updatedBy: 'forged',
      actor: { role: 'GARAGE_ADMIN' },
      openingTime: '00:00',
      bookingHorizonDays: '999',
    }),
    expected,
  );
});

const bounds = [
  ['depositPercent', 1, 99],
  ['maxActiveBookings', 1, 2147483647],
  ['maxCheckoutHolds', 1, 2147483647],
  ['noShowGraceMinutes', 0, 2147483647],
];

for (const [field, min, max] of bounds) {
  test(`${field} is required`, () => {
    const input = { ...form };
    delete input[field];
    expectErrors(input, [field]);
  });

  for (const value of [min, max]) {
    test(`${field} accepts ${value}`, () => {
      assert.deepEqual(parse({ ...form, [field]: String(value) }), {
        ...expected,
        [field]: value,
      });
    });
  }

  for (const value of [min - 1, max + 1]) {
    test(`${field} rejects ${value} as text and as a number`, () => {
      expectErrors({ ...form, [field]: String(value) }, [field]);
      expectErrors({ ...form, [field]: value }, [field]);
    });
  }
}

for (const [label, value] of [
  ['blank text', '   '],
  ['an empty string', ''],
  ['a decimal string', '1.5'],
  ['a fractional number', 1.5],
  ['scientific notation', '1e1'],
  ['a leading plus sign', '+2'],
  ['eleven digits with leading zeros', '00000000001'],
  ['a boolean', true],
  ['null', null],
  ['duplicate form values', ['1', '2']],
  ['a nested object', { value: '1' }],
]) {
  test(`Rejects ${label} for every booking setting`, () => {
    for (const field of Object.keys(form)) {
      expectErrors({ ...form, [field]: value }, [field]);
    }
  });
}

test('Reports all invalid fields together and omits valid fields', () => {
  expectErrors({ ...form, depositPercent: '100', maxCheckoutHolds: '0' }, [
    'depositPercent',
    'maxCheckoutHolds',
  ]);
});
