/**
 * T-67.4 W-38 administrator HTTP route regression tests.
 *
 * US-BK-14, BR-27, MS-BK-09, W-38
 */

import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { describe, test } from 'node:test';

import express from 'express';
import request from 'supertest';

import { createGoodwillRouter } from '../goodwill-routes.js';

const id = randomUUID();

const admin = Object.freeze({
  id: randomUUID(),
  role: 'GARAGE_ADMIN',
});

const path = `/admin/bookings/${id}/goodwill-refund`;

function createBooking(overrides = {}) {
  return {
    id,
    day: '2026-12-23',
    start_at: new Date('2026-12-23T10:00:00Z'),
    end_at: new Date('2026-12-23T11:00:00Z'),
    service_name_snapshot: 'Basic Service',
    technician_id: randomUUID(),
    bay_number: 2,
    status: 'COMPLETED',
    balance_status: 'SETTLED',
    registration_snapshot: 'SYNTHETIC',
    vehicle_id: null,
    customer_id: null,
    admin_note: 'Private administrator information',
    ...overrides,
  };
}

function createTestApp({
  actor = admin,
  portal = 'STAFF',
  booking = createBooking(),
  charges = [],
  failure = null,
} = {}) {
  const app = express();
  const queries = [];

  const db = {
    async query(sql, parameters) {
      queries.push({ sql, parameters });

      if (failure) {
        throw failure;
      }

      if (/FROM payment_transaction t/i.test(sql)) {
        return {
          rows: charges,
          rowCount: charges.length,
        };
      }

      return {
        rows: booking ? [booking] : [],
        rowCount: booking ? 1 : 0,
      };
    },
  };

  app.use((req, res, next) => {
    req.user = actor;
    req.portal = portal;

    res.render = (view, model) => res.json({ view, ...model });

    next();
  });

  app.use(createGoodwillRouter({ db }));

  app.use((error, req, res, next) => {
    if (res.headersSent) {
      return next(error);
    }

    return res.status(error.status ?? 500).json({
      error: error.name,
    });
  });

  return { app, queries };
}

async function getPage(options = {}) {
  const { app } = createTestApp(options);

  return request(app).get(path).expect(200);
}

describe('T-67.4 W-38 administrator HTTP authorisation', () => {
  test('permits an authenticated garage administrator', async () => {
    const { app } = createTestApp();

    await request(app).get(path).expect(200);
  });

  test('rejects unauthenticated access before database retrieval', async () => {
    const { app, queries } = createTestApp({ actor: null });

    await request(app).get(path).expect(403);

    assert.equal(queries.length, 0);
  });

  for (const role of ['CUSTOMER', 'TECHNICIAN', 'TECH_ADMIN', 'SUPER_ADMIN', 'UNKNOWN']) {
    test(`rejects ${role} before booking retrieval`, async () => {
      const { app, queries } = createTestApp({
        actor: {
          id: randomUUID(),
          role,
        },
      });

      await request(app).get(path).expect(403);

      assert.equal(queries.length, 0);
    });
  }

  test('hides the route from the customer portal', async () => {
    const { app, queries } = createTestApp({
      portal: 'APP',
    });

    await request(app).get(path).expect(404);

    assert.equal(queries.length, 0);
  });

  test('rejects forged administrator query parameters', async () => {
    const { app, queries } = createTestApp({
      actor: {
        id: randomUUID(),
        role: 'TECHNICIAN',
      },
    });

    await request(app)
      .get(path)
      .query({
        role: 'GARAGE_ADMIN',
        administratorId: admin.id,
      })
      .expect(403);

    assert.equal(queries.length, 0);
  });

  test('rejects an invalid administrator identity', async () => {
    const { app, queries } = createTestApp({
      actor: {
        id: 'invalid',
        role: 'GARAGE_ADMIN',
      },
    });

    await request(app).get(path).expect(403);

    assert.equal(queries.length, 0);
  });

  test('rejects a malformed booking identifier', async () => {
    const { app, queries } = createTestApp();

    await request(app).get('/admin/bookings/invalid/goodwill-refund').expect(404);

    assert.equal(queries.length, 0);
  });

  test('rejects an unknown booking', async () => {
    const { app } = createTestApp({ booking: null });

    await request(app).get(path).expect(404);
  });
});

describe('T-67.4 W-38 HTTP booking eligibility', () => {
  for (const status of ['COMPLETED', 'NO_SHOW', 'UNRESOLVED']) {
    test(`permits ${status} bookings`, async () => {
      const response = await getPage({
        booking: createBooking({ status }),
      });

      assert.equal(response.body.booking.status, status);
    });
  }

  for (const status of [
    'CONFIRMED',
    'REASSIGNMENT_REQUIRED',
    'PENDING_PAYMENT',
    'CUSTOMER_CANCELLED',
    'CANCELLED_ADMIN',
    'EXPIRED',
  ]) {
    test(`returns conflict for ${status} bookings`, async () => {
      const { app } = createTestApp({
        booking: createBooking({ status }),
      });

      await request(app).get(path).expect(409);
    });
  }

  test('ignores forged booking status query parameters', async () => {
    const { app } = createTestApp({
      booking: createBooking({ status: 'CONFIRMED' }),
    });

    await request(app).get(path).query({ status: 'COMPLETED' }).expect(409);
  });
});

describe('T-67.4 W-38 presentation and privacy', () => {
  test('selects the goodwill refund template', async () => {
    const response = await getPage();

    assert.equal(response.body.view, 'operations/views/goodwill-refund.njk');
  });

  test('prevents private response caching', async () => {
    const response = await getPage();

    assert.match(response.headers['cache-control'], /private/);
    assert.match(response.headers['cache-control'], /no-store/);
  });

  test('provides the correct booking return URL', async () => {
    const response = await getPage();

    assert.equal(response.body.bookingUrl, `/admin/bookings/${id}`);
  });

  test('provides the correct goodwill refund URL', async () => {
    const response = await getPage();

    assert.equal(response.body.goodwillUrl, path);
  });

  test('displays the selected service', async () => {
    const response = await getPage();

    assert.equal(response.body.booking.serviceName, 'Basic Service');
  });

  test('provides UK appointment dates', async () => {
    const response = await getPage();

    assert.equal(response.body.booking.appointmentDate, '23 December 2026');
  });

  test('provides London appointment times', async () => {
    const response = await getPage();

    assert.equal(response.body.booking.startTime, '10:00');
    assert.equal(response.body.booking.endTime, '11:00');
  });

  test('provides service duration', async () => {
    const response = await getPage();

    assert.equal(response.body.booking.durationMinutes, 60);
  });

  test('provides the allocated service bay', async () => {
    const response = await getPage();

    assert.equal(response.body.booking.bayNumber, 2);
  });

  test('excludes private administrator notes', async () => {
    const response = await getPage();

    assert.equal(response.text.includes('Private administrator information'), false);
  });

  test('excludes vehicle registration information', async () => {
    const response = await getPage();

    assert.equal(response.text.includes('SYNTHETIC'), false);
  });

  test('excludes technician identifiers', async () => {
    const technicianId = randomUUID();

    const response = await getPage({
      booking: createBooking({
        technician_id: technicianId,
      }),
    });

    assert.equal(response.text.includes(technicianId), false);
  });

  test('initialises empty form values and errors', async () => {
    const response = await getPage();

    assert.deepEqual(response.body.values, {});
    assert.deepEqual(response.body.errors, {});
  });

  test('disables refunds when no gateway charges exist', async () => {
    const response = await getPage();

    assert.equal(response.body.financials.available, true);
    assert.equal(response.body.financials.canRefund, false);
    assert.equal(response.body.financials.refundableAmount, '\u00a30.00');
    assert.equal(response.body.financials.refundedAmount, '\u00a30.00');
  });

  test('ignores financial information supplied through the URL', async () => {
    const { app } = createTestApp();

    const response = await request(app)
      .get(path)
      .query({
        refundablePence: '999999',
        refundedPence: '0',
        canRefund: 'true',
        refundPercent: '100',
      })
      .expect(200);

    assert.equal(response.body.financials.canRefund, false);
    assert.equal(response.body.financials.refundableAmount, '\u00a30.00');
    assert.deepEqual(response.body.values, {});
  });
});

describe('T-67.4 W-38 database access integrity', () => {
  test('uses a parameterised booking lookup', async () => {
    const { app, queries } = createTestApp();

    await request(app).get(path).expect(200);

    assert.equal(queries.length, 3);
    for (const query of queries) {
      assert.deepEqual(query.parameters, [id]);
      assert.match(query.sql, /\$1/);
      assert.equal(query.sql.includes(id), false);
    }
  });

  test('opening W-38 performs a read-only query', async () => {
    const { app, queries } = createTestApp();

    await request(app).get(path).expect(200);

    assert.equal(queries.length, 3);

    for (const query of queries) {
      assert.match(query.sql, /^\s*SELECT\b/i);

      assert.doesNotMatch(query.sql, /\b(INSERT|UPDATE|DELETE|TRUNCATE)\b/i);
    }
  });

  test('does not modify the retrieved booking', async () => {
    const booking = createBooking();
    const original = structuredClone(booking);

    await getPage({ booking });

    assert.deepEqual(booking, original);
  });

  test('forwards database failures to error middleware', async () => {
    const { app } = createTestApp({
      failure: new Error('Synthetic database failure'),
    });

    await request(app).get(path).expect(500);
  });
});

describe('T-67.4 authoritative W-38 financial retrieval', () => {
  test('displays a refundable deposit supplied by T-64', async () => {
    const { app } = createTestApp({
      charges: [
        {
          id: randomUUID(),
          amount_pence: 600,
          refunded: 0,
          unfinished: 0,
        },
      ],
    });

    const response = await request(app).get(path).expect(200);

    assert.equal(response.body.financials.available, true);
    assert.equal(response.body.financials.refundableAmount, '\u00a36.00');
    assert.equal(response.body.financials.refundedAmount, '\u00a30.00');
  });

  test('displays the combined gateway payment balance', async () => {
    const { app } = createTestApp({
      charges: [
        {
          id: randomUUID(),
          amount_pence: 5400,
          refunded: 0,
          unfinished: 0,
        },
        {
          id: randomUUID(),
          amount_pence: 600,
          refunded: 0,
          unfinished: 0,
        },
      ],
    });

    const response = await request(app).get(path).expect(200);

    assert.equal(response.body.financials.refundableAmount, '\u00a360.00');
  });

  test('displays successful previous refunds', async () => {
    const { app } = createTestApp({
      charges: [
        {
          id: randomUUID(),
          amount_pence: 6000,
          refunded: 1500,
          unfinished: 0,
        },
      ],
    });

    const response = await request(app).get(path).expect(200);

    assert.equal(response.body.financials.refundedAmount, '\u00a315.00');
    assert.equal(response.body.financials.refundableAmount, '\u00a345.00');
  });

  test('excludes pending refund obligations from available funds', async () => {
    const { app } = createTestApp({
      charges: [
        {
          id: randomUUID(),
          amount_pence: 6000,
          refunded: 1200,
          unfinished: 600,
        },
      ],
    });

    const response = await request(app).get(path).expect(200);

    assert.equal(response.body.financials.refundedAmount, '\u00a312.00');
    assert.equal(response.body.financials.refundableAmount, '\u00a342.00');
  });

  test('disables an exhausted refund account', async () => {
    const { app } = createTestApp({
      charges: [
        {
          id: randomUUID(),
          amount_pence: 6000,
          refunded: 6000,
          unfinished: 0,
        },
      ],
    });

    const response = await request(app).get(path).expect(200);

    assert.equal(response.body.financials.available, true);
    assert.equal(response.body.financials.canRefund, false);
    assert.equal(response.body.financials.refundableAmount, '\u00a30.00');
  });

  test('ignores forged URL amounts when authoritative funds exist', async () => {
    const { app } = createTestApp({
      charges: [
        {
          id: randomUUID(),
          amount_pence: 600,
          refunded: 0,
          unfinished: 0,
        },
      ],
    });

    const response = await request(app)
      .get(path)
      .query({
        refundablePence: '999999',
        expectedRefundablePence: '999999',
        collectedPence: '999999',
      })
      .expect(200);

    assert.equal(response.body.financials.refundableAmount, '\u00a36.00');
  });

  test('excludes private gateway transaction identifiers', async () => {
    const transactionId = randomUUID();

    const { app } = createTestApp({
      charges: [
        {
          id: transactionId,
          amount_pence: 600,
          refunded: 0,
          unfinished: 0,
          gateway_tx_ref: 'PRIVATE-GATEWAY-REFERENCE',
        },
      ],
    });

    const response = await request(app).get(path).expect(200);

    assert.equal(response.text.includes(transactionId), false);

    assert.doesNotMatch(response.text, /PRIVATE-GATEWAY-REFERENCE/);
  });

  test('disables malformed financial account information', async () => {
    const { app } = createTestApp({
      charges: [
        {
          id: randomUUID(),
          amount_pence: -100,
          refunded: 0,
          unfinished: 0,
        },
      ],
    });

    const response = await request(app).get(path).expect(200);

    assert.equal(response.body.financials.available, false);
    assert.equal(response.body.financials.canRefund, false);
    assert.equal(response.body.financials.refundableAmount, null);
  });
});
