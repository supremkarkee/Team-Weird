import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { describe, test } from 'node:test';

import express from 'express';
import request from 'supertest';

import { createManualSettlementRouter } from '../manual-settlement-routes.js';

function administrator() {
  return {
    id: randomUUID(),
    role: 'GARAGE_ADMIN',
  };
}

function bookingRow(overrides = {}) {
  const id = randomUUID();

  return {
    id,
    booking_id: id,
    day: '2026-12-28',
    start_at: new Date('2026-12-28T11:00:00Z'),
    end_at: new Date('2026-12-28T12:00:00Z'),
    service_name_snapshot: 'Basic Service',
    technician_id: randomUUID(),
    bay_number: 2,
    status: 'COMPLETED',
    balance_status: 'OUTSTANDING',
    balance_pence: 5400,
    vehicle_id: null,
    customer_id: null,
    registration_snapshot: null,
    admin_note: 'PRIVATE_ADMIN_NOTE',
    failed_at: null,
    last_error_code: 'PRIVATE_ERROR',
    gateway_tx_ref: 'PRIVATE_GATEWAY',
    gateway_payment_token_encrypted: 'PRIVATE_TOKEN',
    ...overrides,
  };
}

function createTestApp({
  actor = administrator(),
  portal = 'STAFF',
  row = bookingRow(),
  balances,
  failure,
} = {}) {
  const app = express();
  const calls = [];

  const db = {
    async query(sql, parameters) {
      calls.push({ sql, parameters });

      if (failure) {
        throw failure;
      }

      if (/\bLATERAL\b/i.test(sql)) {
        const rows = balances ?? (row ? [row] : []);

        return {
          rows,
          rowCount: rows.length,
        };
      }

      return {
        rows: row ? [row] : [],
        rowCount: row ? 1 : 0,
      };
    },
  };

  app.use((req, res, next) => {
    req.user = actor;
    req.portal = portal;

    res.render = (view, data) => res.json({ view, ...data });

    next();
  });

  app.use(createManualSettlementRouter({ db }));

  app.use((error, req, res, _next) => {
    res.status(error.status ?? 500).json({
      error: error.name,
    });
  });

  return {
    app,
    row,
    calls,
    url: `/admin/bookings/${row?.id ?? randomUUID()}/manual-settlement`,
  };
}

describe('T-68.4 administrator settlement GET access', () => {
  test('permits authenticated garage administrators', async () => {
    const { app, url } = createTestApp();

    await request(app).get(url).expect(200);
  });

  for (const role of [
    'CUSTOMER',
    'TECHNICIAN',
    'TECH_ADMIN',
    'SUPER_ADMIN',
    'UNKNOWN',
    'garage_admin',
  ]) {
    test(`rejects ${role} before database access`, async () => {
      const { app, url, calls } = createTestApp({
        actor: { id: randomUUID(), role },
      });

      await request(app).get(url).expect(403);

      assert.equal(calls.length, 0);
    });
  }

  test('rejects unauthenticated access', async () => {
    const { app, url, calls } = createTestApp({
      actor: null,
    });

    await request(app).get(url).expect(403);

    assert.equal(calls.length, 0);
  });

  test('rejects an administrator without a valid identity', async () => {
    const { app, url, calls } = createTestApp({
      actor: { id: 'invalid', role: 'GARAGE_ADMIN' },
    });

    await request(app).get(url).expect(403);

    assert.equal(calls.length, 0);
  });

  test('hides the route from the customer portal', async () => {
    const { app, url, calls } = createTestApp({
      portal: 'APP',
    });

    await request(app).get(url).expect(404);

    assert.equal(calls.length, 0);
  });

  test('rejects submitted administrator query parameters', async () => {
    const { app, url, calls } = createTestApp({
      actor: { id: randomUUID(), role: 'TECHNICIAN' },
    });

    await request(app)
      .get(url)
      .query({
        role: 'GARAGE_ADMIN',
        actorId: randomUUID(),
        isAdmin: 'true',
      })
      .expect(403);

    assert.equal(calls.length, 0);
  });
});

describe('T-68.4 booking and balance restrictions', () => {
  for (const id of ['invalid', '123', 'undefined', 'null', 'not-a-uuid']) {
    test(`rejects booking identifier ${id}`, async () => {
      const { app, calls } = createTestApp();

      await request(app).get(`/admin/bookings/${id}/manual-settlement`).expect(404);

      assert.equal(calls.length, 0);
    });
  }

  test('rejects an unknown booking', async () => {
    const { app, url } = createTestApp({ row: null });

    await request(app).get(url).expect(404);
  });

  for (const status of ['SETTLED', 'DEPOSIT_PAID', 'AWAITING_DEPOSIT', 'UNKNOWN', null]) {
    test(`rejects balance status ${String(status)}`, async () => {
      const { app, url, calls } = createTestApp({
        row: bookingRow({ balance_status: status }),
      });

      await request(app).get(url).expect(409);

      assert.equal(calls.length, 1);
    });
  }

  test('rejects a missing outstanding payment record', async () => {
    const { app, url } = createTestApp({
      balances: [],
    });

    await request(app).get(url).expect(409);
  });

  test('rejects a payment record for another booking', async () => {
    const { app, url } = createTestApp({
      balances: [bookingRow()],
    });

    await request(app).get(url).expect(409);
  });

  test('rejects duplicate outstanding payment records', async () => {
    const row = bookingRow();

    const { app, url } = createTestApp({
      row,
      balances: [row, row],
    });

    await request(app).get(url).expect(409);
  });

  for (const amount of [0, -1, 1.5, null, '5400']) {
    test(`rejects invalid amount ${String(amount)}`, async () => {
      const { app, url } = createTestApp({
        row: bookingRow({ balance_pence: amount }),
      });

      await request(app).get(url).expect(409);
    });
  }
});

describe('T-68.4 settlement presentation and navigation', () => {
  test('selects the settlement template', async () => {
    const { app, url } = createTestApp();

    const response = await request(app).get(url).expect(200);

    assert.equal(response.body.view, 'operations/views/manual-settlement.njk');
  });

  test('presents the correct booking and appointment', async () => {
    const { app, url, row } = createTestApp();

    const response = await request(app).get(url).expect(200);

    const settlement = response.body.settlement;

    assert.equal(settlement.bookingId, row.id);
    assert.equal(settlement.serviceName, 'Basic Service');
    assert.equal(settlement.appointmentDate, '28 December 2026');
    assert.equal(settlement.startTime, '11:00');
    assert.equal(settlement.endTime, '12:00');
    assert.equal(settlement.bayNumber, 2);
  });

  test('presents the authoritative outstanding amount', async () => {
    const { app, url } = createTestApp();

    const response = await request(app).get(url).expect(200);

    assert.equal(response.body.settlement.outstandingAmount, '\u00a354.00');
  });

  test('provides booking detail navigation', async () => {
    const { app, url, row } = createTestApp();

    const response = await request(app).get(url).expect(200);

    assert.equal(response.body.bookingUrl, `/admin/bookings/${row.id}`);
  });

  test('provides settlement action navigation', async () => {
    const { app, url } = createTestApp();

    const response = await request(app).get(url).expect(200);

    assert.equal(response.body.settlementUrl, url);
  });

  test('suppresses unavailable W-37 payment queue navigation', async () => {
    const { app, url } = createTestApp();

    const response = await request(app).get(url).expect(200);

    assert.equal(response.body.paymentsUrl, null);
  });

  test('initialises empty form values and errors', async () => {
    const { app, url } = createTestApp();

    const response = await request(app).get(url).expect(200);

    assert.deepEqual(response.body.values, {});
    assert.deepEqual(response.body.errors, {});
  });

  test('enables settlement execution through the payment contract', async () => {
    const { app, url } = createTestApp();

    const response = await request(app).get(url).expect(200);

    assert.equal(response.body.processingAvailable, true);
  });

  test('ignores submitted financial query parameters', async () => {
    const { app, url } = createTestApp();

    const response = await request(app)
      .get(url)
      .query({
        amountPence: '1',
        balancePence: '999999',
        balanceStatus: 'SETTLED',
        processingAvailable: 'false',
      })
      .expect(200);

    assert.equal(response.body.settlement.outstandingAmount, '\u00a354.00');

    assert.equal(response.body.processingAvailable, true);
  });
});

describe('T-68.4 settlement privacy and query integrity', () => {
  test('prevents private settlement page caching', async () => {
    const { app, url } = createTestApp();

    const response = await request(app).get(url).expect(200);

    assert.match(response.headers['cache-control'], /private/);
    assert.match(response.headers['cache-control'], /no-store/);
  });

  test('excludes private financial and administrator information', async () => {
    const { app, url, row } = createTestApp();

    const response = await request(app).get(url).expect(200);

    const output = JSON.stringify(response.body);

    assert.ok(!output.includes('PRIVATE_'));
    assert.ok(!output.includes(row.technician_id));
  });

  test('performs read-only booking and payment queries', async () => {
    const { app, url, calls } = createTestApp();

    await request(app).get(url).expect(200);

    assert.equal(calls.length, 2);

    for (const call of calls) {
      assert.match(call.sql, /^\s*SELECT\b/i);

      assert.doesNotMatch(call.sql, /\b(INSERT|UPDATE|DELETE|TRUNCATE)\b/i);
    }
  });

  test('forwards database failures without exposing private details', async () => {
    const { app, url } = createTestApp({
      failure: new Error('PRIVATE_DATABASE_INFORMATION'),
    });

    const response = await request(app).get(url).expect(500);

    assert.ok(!JSON.stringify(response.body).includes('PRIVATE_DATABASE_INFORMATION'));
  });
});
