import { z } from 'zod';
import { ValidationError } from './errors.js';

/**
 * Makes a field optional for HTML forms, where an empty box arrives as ''.
 * @param {z.ZodType} schema
 */
export function optional(schema) {
  return z.preprocess(
    (value) => (typeof value === 'string' && value.trim() === '' ? undefined : value),
    schema.optional(),
  );
}

/**
 * Validate `data` against `schema`. Returns only the parsed data, so unknown
 * fields are dropped (NFR-SEC-02). Throws ValidationError with one message per field.
 * @template {z.ZodType} S
 * @param {S} schema
 * @param {unknown} data
 * @returns {z.infer<S>}
 */
export function validate(schema, data) {
  const result = schema.safeParse(data);
  if (result.success) return result.data;

  /** @type {Record<string, string>} */
  const fields = {};
  for (const issue of result.error.issues) {
    const key = issue.path.length > 0 ? issue.path.join('.') : '_form';
    fields[key] ??= issue.message;
  }
  throw new ValidationError(fields);
}

/** Accepted email shape: one @, a dot in the domain, no spaces or brackets (ERD §1). */
export const EMAIL_PATTERN = /^[^\s@<>()[\]\\,;:"]+@[^\s@<>()[\]\\,;:"]+\.[^\s@<>()[\]\\,;:"]+$/;

/**
 * ERD §2: UK numbers stored as E.164, e.g. "07700 900123" -> "+447700900123".
 * Returns null if the value is not a UK number.
 * @param {string} value
 * @returns {string|null}
 */
export function toUkE164(value) {
  const digits = value.replace(/[\s().-]/g, '');
  if (/^0[1-9]\d{9}$/.test(digits)) return `+44${digits.slice(1)}`;
  if (/^\+44[1-9]\d{9}$/.test(digits)) return digits;
  if (/^0044[1-9]\d{9}$/.test(digits)) return `+${digits.slice(2)}`;
  return null;
}
