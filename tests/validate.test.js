import { test } from 'node:test';
import assert from 'node:assert/strict';
import { z } from 'zod';
import { validate, optional } from '../src/shared/validate.js';
import { ValidationError } from '../src/shared/errors.js';

const schema = z.object({
  name: z.string().min(1, 'Enter a name'),
  phone: optional(z.string().max(20, 'Too long')),
});

test('returns only the parsed fields', () => {
  const data = validate(schema, { name: 'Ana', phone: '', role: 'ADMIN' });
  assert.equal(data.name, 'Ana');
  assert.equal(data.phone, undefined);
  assert.equal('role' in data, false); // unknown fields are dropped (mass assignment)
});

test('throws ValidationError keyed by field', () => {
  assert.throws(
    () => validate(schema, { name: '', phone: 'x'.repeat(21) }),
    (err) =>
      err instanceof ValidationError &&
      err.status === 400 &&
      err.fields.name === 'Enter a name' &&
      err.fields.phone === 'Too long',
  );
});

test('optional() treats blank strings as missing', () => {
  assert.equal(validate(schema, { name: 'Ana', phone: '   ' }).phone, undefined);
  assert.deepEqual(validate(schema, { name: 'Ana', phone: '0123' }), {
    name: 'Ana',
    phone: '0123',
  });
});
