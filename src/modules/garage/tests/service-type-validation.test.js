// T-23.1, US-BK-17, BR-19, EC-26, EC-29
// Service validation and monetary boundary tests.

import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { test } from 'node:test';

import {
  createServiceSchema,
  updateServiceSchema,
  serviceStatusSchema,
} from '../service-type-validation.js';

import { hasChargeableDeposit, splitDeposit } from '../../../shared/money.js';

import { validate } from '../../../shared/validate.js';

// Fictional valid service configuration.
const validService = {
  name: 'Basic Service',
  description: 'Routine vehicle maintenance',
  durationMinutes: '60',
  price: '60.00',
};

// Verify that invalid input produces a validation error.
function expectInvalid(changes, field) {
  assert.throws(
    () =>
      validate(createServiceSchema, {
        ...validService,
        ...changes,
      }),
    (error) => {
      assert.equal(error.status, 400);
      assert.ok(error.fields[field]);

      return true;
    },
  );
}

// Test 1: Accept a complete service.
test('US-BK-17: accepts a valid garage service', () => {
  const result = validate(createServiceSchema, validService);

  assert.deepEqual(result, {
    name: 'Basic Service',
    description: 'Routine vehicle maintenance',
    durationMinutes: 60,
    price: 6000,
  });
});

// Test 2: Remove unnecessary whitespace.
test('Trims service names and descriptions', () => {
  const result = validate(createServiceSchema, {
    ...validService,
    name: '  Basic Service  ',
    description: '  Routine maintenance  ',
  });

  assert.equal(result.name, 'Basic Service');
  assert.equal(result.description, 'Routine maintenance');
});

// Test 3: Optional descriptions.
test('Converts an empty description to null', () => {
  const result = validate(createServiceSchema, {
    ...validService,
    description: '   ',
  });

  assert.equal(result.description, null);
});

// Test 4: Mass assignment prevention.
test('NFR-SEC-02: strips unrelated and privileged fields', () => {
  const result = validate(createServiceSchema, {
    ...validService,
    id: randomUUID(),
    isActive: false,
    pricePence: 1,
    actorRole: 'GARAGE_ADMIN',
    createdAt: '2026-01-01',
  });

  assert.deepEqual(result, {
    name: 'Basic Service',
    description: 'Routine vehicle maintenance',
    durationMinutes: 60,
    price: 6000,
  });
});

// Tests 5-7: Supported service durations.
for (const duration of [60, 120, 180]) {
  test(`Accepts a ${duration}-minute service`, () => {
    const result = validate(createServiceSchema, {
      ...validService,
      durationMinutes: String(duration),
    });

    assert.equal(result.durationMinutes, duration);
  });
}

// Tests 8-11: Service name and description validation.
test('Rejects a missing service name', () => {
  expectInvalid({ name: undefined }, 'name');
});

test('Rejects a whitespace-only service name', () => {
  expectInvalid({ name: '   ' }, 'name');
});

test('Rejects a service name exceeding 100 characters', () => {
  expectInvalid({ name: 'A'.repeat(101) }, 'name');
});

test('Rejects a description exceeding 500 characters', () => {
  expectInvalid({ description: 'A'.repeat(501) }, 'description');
});

// Tests 12-15: Unsupported durations.
for (const duration of ['0', '30', '90', '240']) {
  test(`Rejects an unsupported duration of ${duration} minutes`, () => {
    expectInvalid({ durationMinutes: duration }, 'durationMinutes');
  });
}

// Tests 16-21: Invalid monetary values.
const invalidPrices = [
  ['missing price', undefined],
  ['zero price', '0.00'],
  ['negative price', '-10.00'],
  ['more than two decimal places', '10.999'],
  ['non-numeric price', 'invalid'],
  ['price exceeding PostgreSQL integer capacity', '21474836.48'],
];

for (const [reason, price] of invalidPrices) {
  test(`Rejects ${reason}`, () => {
    expectInvalid({ price }, 'price');
  });
}

// Test 22: Exact integer-pence conversion.
test('Converts decimal pounds into exact integer pence', () => {
  const result = validate(createServiceSchema, {
    ...validService,
    price: '19.99',
  });

  assert.equal(result.price, 1999);
  assert.equal(Number.isInteger(result.price), true);
});

// Test 23: Maximum supported PostgreSQL integer amount.
test('Accepts the maximum supported integer-pence price', () => {
  const result = validate(createServiceSchema, {
    ...validService,
    price: '21474836.47',
  });

  assert.equal(result.price, 2147483647);
});

// Test 24: Valid service update.
test('Accepts an existing service identifier when updating', () => {
  const serviceId = randomUUID();

  const result = validate(updateServiceSchema, {
    ...validService,
    serviceId,
    durationMinutes: '120',
    price: '125.50',
  });

  assert.equal(result.serviceId, serviceId);
  assert.equal(result.durationMinutes, 120);
  assert.equal(result.price, 12550);
});

// Test 25: Reject malformed identifiers.
test('Rejects invalid service identifiers', () => {
  assert.throws(
    () =>
      validate(updateServiceSchema, {
        ...validService,
        serviceId: 'invalid-identifier',
      }),
    { status: 400 },
  );

  assert.throws(
    () =>
      validate(serviceStatusSchema, {
        serviceId: 'invalid-identifier',
      }),
    { status: 400 },
  );
});

// Test 26: Prevent status manipulation through submitted fields.
test('Service status validation accepts only the service identifier', () => {
  const serviceId = randomUUID();

  const result = validate(serviceStatusSchema, {
    serviceId,
    isActive: true,
    price: '0.01',
    durationMinutes: '999',
    actorRole: 'GARAGE_ADMIN',
  });

  assert.deepEqual(result, { serviceId });
});

// Test 27: Normal deposit and balance calculation.
test('BR-19: calculates a 10 percent deposit on a £60 service', () => {
  const result = splitDeposit(6000, 10);

  assert.deepEqual(result, {
    depositPence: 600,
    balancePence: 5400,
  });

  assert.equal(hasChargeableDeposit(6000, 10), true);
});

// Test 28: Deposit rounded down to zero.
test('EC-26: rejects a 4p service at a 10 percent deposit', () => {
  const result = splitDeposit(4, 10);

  assert.equal(result.depositPence, 0);
  assert.equal(result.balancePence, 4);

  assert.equal(hasChargeableDeposit(4, 10), false);
});

// Test 29: Remaining balance rounded down to zero.
test('EC-26: rejects a 50p service at a 99 percent deposit', () => {
  const result = splitDeposit(50, 99);

  assert.equal(result.depositPence, 50);
  assert.equal(result.balancePence, 0);

  assert.equal(hasChargeableDeposit(50, 99), false);
});

// Test 30: Smallest chargeable price at a 10 percent deposit.
test('BR-19: accepts the 5p half-up rounding boundary at 10 percent', () => {
  const result = splitDeposit(5, 10);

  assert.deepEqual(result, {
    depositPence: 1,
    balancePence: 4,
  });

  assert.equal(hasChargeableDeposit(5, 10), true);

  assert.equal(result.depositPence + result.balancePence, 5);
});
