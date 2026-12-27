import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { describe, test } from 'node:test';

import {
  manualSettlementBookingIdSchema,
  externalReferenceSchema,
  manualSettlementSchema,
} from '../manual-settlement-validation.js';

describe('T-68.4 booking identifier validation', () => {
  test('accepts a valid booking UUID', () => {
    const id = randomUUID();

    assert.equal(manualSettlementBookingIdSchema.parse(id), id);
  });

  for (const [description, value] of [
    ['empty identifier', ''],
    ['whitespace identifier', '   '],
    ['arbitrary text', 'invalid'],
    ['incomplete UUID', '12345678-1234'],
    ['null', null],
    ['undefined', undefined],
    ['number', 123],
    ['boolean', true],
    ['array', [randomUUID()]],
    ['object', { id: randomUUID() }],
    ['UUID with leading whitespace', ` ${randomUUID()}`],
    ['UUID with trailing whitespace', `${randomUUID()} `],
    ['multiple identifiers', `${randomUUID()},${randomUUID()}`],
  ]) {
    test(`rejects ${description}`, () => {
      assert.equal(manualSettlementBookingIdSchema.safeParse(value).success, false);
    });
  }
});

describe('T-68.4 valid external references', () => {
  for (const [description, value] of [
    ['cash receipt', 'CASH-2026-001'],
    ['counter payment', 'COUNTER-000123'],
    ['bank transfer', 'BANK/2026/0042'],
    ['receipt number', '12345678'],
    ['leading zeroes', '00001234'],
    ['mixed case', 'Payment-AbC-123'],
    ['single character', 'A'],
    ['internal spaces', 'Receipt 2026 123'],
    ['internal punctuation', 'POS:2026-12-24/001'],
    ['underscore', 'BANK_TRANSFER_001'],
    ['periods', 'REF.2026.001'],
    ['repeated internal spaces', 'Counter  Receipt  01'],
    ['unicode letters', 'R\u00e9f\u00e9rence-001'],
  ]) {
    test(`accepts ${description}`, () => {
      assert.equal(externalReferenceSchema.parse(value), value);
    });
  }

  for (const [description, value] of [
    ['leading spaces', '   REF-001'],
    ['trailing spaces', 'REF-001   '],
    ['surrounding spaces', '   REF-001   '],
    ['surrounding tabs', '\tREF-001\t'],
    ['surrounding line breaks', '\nREF-001\n'],
    ['surrounding mixed whitespace', ' \t REF-001 \n'],
  ]) {
    test(`normalises ${description}`, () => {
      assert.equal(externalReferenceSchema.parse(value), 'REF-001');
    });
  }
});

describe('T-68.4 BR-39 mandatory external reference', () => {
  for (const [description, value] of [
    ['empty string', ''],
    ['spaces', '    '],
    ['tabs', '\t\t'],
    ['newlines', '\n\n'],
    ['carriage returns', '\r\r'],
    ['mixed whitespace', ' \t\n\r '],
    ['non-breaking spaces', '\u00a0\u00a0'],
    ['null', null],
    ['undefined', undefined],
    ['integer', 123],
    ['zero', 0],
    ['decimal', 12.5],
    ['true', true],
    ['false', false],
    ['empty array', []],
    ['single-item array', ['REF-001']],
    ['repeated form fields', ['REF-001', 'REF-002']],
    ['empty object', {}],
    ['nested object', { reference: 'REF-001' }],
  ]) {
    test(`rejects ${description}`, () => {
      const result = externalReferenceSchema.safeParse(value);

      assert.equal(result.success, false);
      assert.ok(result.error.issues.length > 0);
    });
  }

  test('rejects an omitted external reference', () => {
    const result = manualSettlementSchema.safeParse({});

    assert.equal(result.success, false);

    assert.deepEqual(result.error.issues[0].path, ['externalReference']);
  });

  test('provides a meaningful mandatory reference message', () => {
    const result = manualSettlementSchema.safeParse({
      externalReference: '',
    });

    assert.equal(result.success, false);

    assert.equal(result.error.issues[0].message, 'Enter an external payment reference.');
  });
});

describe('T-68.4 external reference control characters', () => {
  for (const [description, value] of [
    ['embedded null byte', 'REF\u0000001'],
    ['embedded newline', 'REF\n001'],
    ['embedded carriage return', 'REF\r001'],
    ['embedded tab', 'REF\t001'],
    ['embedded escape character', 'REF\u001b001'],
    ['embedded backspace', 'REF\b001'],
    ['embedded form feed', 'REF\f001'],
    ['embedded delete character', 'REF\u007f001'],
    ['embedded vertical tab', 'REF\u000b001'],
  ]) {
    test(`rejects ${description}`, () => {
      assert.equal(externalReferenceSchema.safeParse(value).success, false);
    });
  }
});

describe('T-68.4 settlement request field restrictions', () => {
  for (const [field, value] of [
    ['bookingId', randomUUID()],
    ['actorId', randomUUID()],
    ['administratorId', randomUUID()],
    ['processedBy', randomUUID()],
    ['processed_by', randomUUID()],
    ['role', 'GARAGE_ADMIN'],
    ['amountPence', 999999],
    ['balancePence', 0],
    ['depositPence', 0],
    ['pricePence', 1],
    ['balanceStatus', 'SETTLED'],
    ['status', 'SUCCEEDED'],
    ['transactionType', 'MANUAL_SETTLEMENT'],
    ['transactionId', randomUUID()],
    ['invoiceNumber', 'INV-TEST-001'],
    ['idempotencyKey', randomUUID()],
    ['gatewayReference', 'TEST-GATEWAY'],
    ['paymentToken', 'TEST-TOKEN'],
    ['refundPercent', 100],
    ['settledAt', '2026-12-24T10:00:00Z'],
    ['_csrf', 'synthetic-token'],
  ]) {
    test(`excludes submitted ${field}`, () => {
      const result = manualSettlementSchema.parse({
        externalReference: 'COUNTER-001',
        [field]: value,
      });

      assert.deepEqual(result, {
        externalReference: 'COUNTER-001',
      });
    });
  }

  test('excludes combined financial and identity overrides', () => {
    const result = manualSettlementSchema.parse({
      externalReference: '  RECEIPT-106  ',
      processedBy: randomUUID(),
      amountPence: 0,
      balanceStatus: 'SETTLED',
      role: 'GARAGE_ADMIN',
    });

    assert.deepEqual(result, {
      externalReference: 'RECEIPT-106',
    });
  });

  test('does not mutate the original submitted form', () => {
    const form = Object.freeze({
      externalReference: '  RECEIPT-107  ',
      amountPence: 999999,
    });

    const result = manualSettlementSchema.parse(form);

    assert.equal(result.externalReference, 'RECEIPT-107');
    assert.equal(form.externalReference, '  RECEIPT-107  ');
    assert.equal(form.amountPence, 999999);
  });
});

describe('T-68.4 payment contract reference length', () => {
  test('accepts the minimum one-character reference', () => {
    assert.equal(externalReferenceSchema.parse('A'), 'A');
  });

  test('accepts a 99-character reference', () => {
    const reference = 'A'.repeat(99);

    assert.equal(externalReferenceSchema.parse(reference), reference);
  });

  test('accepts the maximum 100-character reference', () => {
    const reference = 'A'.repeat(100);

    assert.equal(externalReferenceSchema.parse(reference), reference);
  });

  test('rejects a 101-character reference', () => {
    assert.equal(externalReferenceSchema.safeParse('A'.repeat(101)).success, false);
  });

  test('rejects excessively long references', () => {
    assert.equal(externalReferenceSchema.safeParse('A'.repeat(1000)).success, false);
  });

  test('applies length validation after trimming whitespace', () => {
    const reference = 'A'.repeat(100);

    assert.equal(externalReferenceSchema.parse(`  ${reference}  `), reference);
  });

  test('associates excessive length with the reference field', () => {
    const result = manualSettlementSchema.safeParse({
      externalReference: 'A'.repeat(101),
    });

    assert.equal(result.success, false);

    assert.deepEqual(result.error.issues[0].path, ['externalReference']);

    assert.match(result.error.issues[0].message, /100 characters/);
  });
});
