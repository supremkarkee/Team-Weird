import assert from 'node:assert/strict';
import { test } from 'node:test';
import { buildScheduleGrid } from '../schedule-grid.js';
import { currentGarageDay } from '../repository.js';

const settings = { timeZone: 'Europe/London', openingTime: '09:00', closingTime: '17:00' };
const bays = [1, 2, 3, 4].map((bayNumber) => ({ bayNumber }));
const technicians = [{ id: 'tech-a', fullName: 'Synthetic Technician' }];
function booking(id, bayNumber, start = 9, hours = 1, status = 'CONFIRMED') {
  return {
    id,
    bayNumber,
    technicianId: 'tech-a',
    serviceNameSnapshot: 'Synthetic service',
    startAt: `2099-01-05T${String(start).padStart(2, '0')}:00:00Z`,
    endAt: `2099-01-05T${String(start + hours).padStart(2, '0')}:00:00Z`,
    status,
  };
}
const build = (bookings = [], overrides = {}) =>
  buildScheduleGrid({ settings, bays, technicians, bookings, ...overrides });
const cards = (grid) => grid.rows.flatMap((row) => row.cells.filter((cell) => cell.booking));

test('W-29: a busy day retains every booking and spans one, two and three hours', () => {
  const records = [booking('a', 1), booking('b', 2, 9, 2), booking('c', 3, 9, 3), booking('d', 4)];
  const grid = build(records);
  assert.equal(grid.bookingCount, 4);
  assert.equal(grid.columns.length, 9);
  assert.deepEqual(
    cards(grid).map((cell) => cell.span),
    [1, 2, 3, 1],
  );
  assert.deepEqual(
    cards(grid).map((cell) => cell.booking.id),
    ['a', 'b', 'c', 'd'],
  );
  for (const { booking: card } of cards(grid)) {
    assert.equal(card.service, 'Synthetic service');
    assert.equal(card.technician, 'Synthetic Technician');
    assert.equal(card.status, 'CONFIRMED');
  }
});

test('W-29 / BR-03: adjoining bookings share a row, without an extra occupied hour', () => {
  const grid = build([booking('a', 1, 9, 2), booking('b', 1, 11)]);
  assert.equal(grid.rows.filter((row) => row.bayNumber === 1).length, 1);
  assert.equal(cards(grid)[0].booking.endLabel, '11:00');
  assert.equal(cards(grid)[1].booking.startLabel, '11:00');
});

test('W-29: overlapping historical records are not overwritten or rendered twice', () => {
  const grid = build([booking('a', 1, 9, 2), booking('b', 1, 9, 1, 'CANCELLED_ADMIN')]);
  const rows = grid.rows.filter((row) => row.bayNumber === 1);
  assert.equal(rows.length, 2);
  assert.equal(rows[0].rowSpan, 2);
  assert.deepEqual(
    cards(grid)
      .map((cell) => cell.booking.id)
      .sort(),
    ['a', 'b'],
  );
});

test('W-29: an open empty day retains bays and the configured time axis', () => {
  const grid = build();
  assert.equal(grid.bookingCount, 0);
  assert.equal(grid.rows.length, 4);
  assert.equal(grid.columns[1].label, '09:00–10:00');
  assert.equal(grid.columns.at(-1).label, '16:00–17:00');
  for (const row of grid.rows) {
    assert.deepEqual(
      row.cells,
      Array.from({ length: 8 }, () => ({ span: 1 })),
    );
  }
});

test('W-29 / CFG-01: summer instants render in garage time, not UTC or the server zone', () => {
  const summer = {
    ...booking('a', 1),
    startAt: '2099-07-06T08:00:00Z',
    endAt: '2099-07-06T10:00:00Z',
  };
  const cell = cards(build([summer]))[0];
  assert.equal(cell.booking.startLabel, '09:00');
  assert.equal(cell.booking.endLabel, '11:00');
  assert.equal(cell.span, 2);
});

test('W-29: partial opening hours are preserved as explicit grid boundaries', () => {
  const grid = build([booking('a', 1, 10)], { settings: { ...settings, openingTime: '09:30' } });
  assert.equal(grid.columns[1].label, '09:30–10:00');
  assert.equal(grid.columns[2].label, '10:00–11:00');
});

test('W-29: historical bays and times remain visible after settings change', () => {
  const grid = build([booking('a', 5, 8)], { settings: { ...settings, openingTime: '10:00' } });
  assert.equal(grid.columns[1].label, '08:00–09:00');
  assert.equal(grid.rows.at(-1).bayNumber, 5);
  assert.equal(grid.rows.at(-1).inactive, true);
  assert.equal(cards(grid).length, 1);
});

test('W-29: inactive assignments are labelled without exposing their UUID', () => {
  const grid = build([booking('a', 1)], { technicians: [] });
  assert.equal(cards(grid)[0].booking.technician, 'Technician no longer active');
  assert.equal(JSON.stringify(grid).includes('tech-a'), false);
});

test('W-29 [Sec]: the view model excludes customer details, notes and payment data', () => {
  const record = {
    ...booking('a', 1),
    adminNote: 'PRIVATE_NOTE',
    token: 'PRIVATE_TOKEN',
    customerEmail: 'PRIVATE_EMAIL',
    balancePence: 987654,
  };
  const visible = JSON.stringify(build([record]));
  for (const hidden of ['PRIVATE_NOTE', 'PRIVATE_TOKEN', 'PRIVATE_EMAIL', '987654']) {
    assert.equal(visible.includes(hidden), false);
  }
});

test('W-29 / BR-45: the default date uses a parameterised database clock query', async () => {
  const db = {
    query: async (text, values) => {
      assert.match(text, /now\(\) AT TIME ZONE \$1/);
      assert.deepEqual(values, ['Europe/London']);
      return { rows: [{ day: '2099-01-05' }] };
    },
  };
  assert.equal(await currentGarageDay('Europe/London', { db }), '2099-01-05');
});
