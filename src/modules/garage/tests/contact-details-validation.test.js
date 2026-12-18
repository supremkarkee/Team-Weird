// T-23.2, US-PUB-01, BR-25, W-36, NFR-SEC-02: contact details validation.
import assert from 'node:assert/strict';
import { describe, test } from 'node:test';

import { ValidationError } from '../../../shared/errors.js';
import { validate } from '../../../shared/validate.js';
import { contactDetailsSchema } from '../contact-details-validation.js';

const valid = {
  contactPhone: '01632 960123',
  contactEmail: '  Hello@Garage.Example.Test ',
  contactAddress: '1 Test Street\r\nTesttown TE1 1ST',
};

const refused = (form) => {
  try {
    validate(contactDetailsSchema, form);
  } catch (error) {
    assert.ok(error instanceof ValidationError);
    return error.fields;
  }
  assert.fail('Expected the contact details to be refused');
};

describe('T-23.2: contact details validation', () => {
  test('valid details are cleaned up for storage', () => {
    assert.deepEqual(validate(contactDetailsSchema, valid), {
      contactPhone: '+441632960123',
      contactEmail: 'hello@garage.example.test',
      contactAddress: '1 Test Street\nTesttown TE1 1ST',
    });
  });

  test('+44 and 0044 phone numbers are stored in the same E.164 form', () => {
    for (const contactPhone of ['+44 1632 960123', '0044 1632 960123', '(01632) 960-123']) {
      const result = validate(contactDetailsSchema, { ...valid, contactPhone });
      assert.equal(result.contactPhone, '+441632960123', contactPhone);
    }
  });

  test('each field is required', () => {
    assert.deepEqual(Object.keys(refused({})).sort(), [
      'contactAddress',
      'contactEmail',
      'contactPhone',
    ]);
  });

  test('bad values are refused with a message for that field', () => {
    for (const [field, value] of [
      ['contactPhone', '12345'],
      ['contactPhone', '00123456789'],
      ['contactPhone', '+1 202 555 0100'],
      ['contactEmail', 'not-an-email'],
      ['contactEmail', '   '],
      ['contactEmail', `${'a'.repeat(250)}@example.test`],
      ['contactAddress', '   '],
      ['contactAddress', 'x'.repeat(301)],
      ['contactAddress', 'Bad\u0007char'],
      ['contactAddress', 'Tab\there'],
    ]) {
      const fields = refused({ ...valid, [field]: value });
      assert.deepEqual(Object.keys(fields), [field], `${field}: ${JSON.stringify(value)}`);
    }
  });

  test('NFR-SEC-02: unknown fields are dropped', () => {
    const result = validate(contactDetailsSchema, { ...valid, id: 2, updated_by: 'x', role: 'x' });
    assert.deepEqual(Object.keys(result).sort(), [
      'contactAddress',
      'contactEmail',
      'contactPhone',
    ]);
  });
});
