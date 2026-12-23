import assert from 'node:assert/strict';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import nunjucks from 'nunjucks';
import { buildScheduleGrid } from '../schedule-grid.js';

const here = path.dirname(fileURLToPath(import.meta.url));
const views = nunjucks.configure(
  [path.resolve(here, '../../../views'), path.resolve(here, '../../../modules')],
  { autoescape: true },
);
const page = { day: '2099-01-05', dayLabel: 'Monday, 5 January 2099', timeZone: 'Europe/London' };
const render = (schedule) =>
  views.render('operations/views/day-schedule.njk', {
    schedule,
    values: { day: page.day },
    errors: {},
  });

test('W-29: the real template renders booking spans and escapes service and technician names', () => {
  const grid = buildScheduleGrid({
    settings: { timeZone: page.timeZone, openingTime: '09:00', closingTime: '17:00' },
    bays: [{ bayNumber: 1 }],
    technicians: [{ id: 'tech-a', fullName: '<script>staff()</script>' }],
    bookings: [
      {
        id: 'booking-a',
        bayNumber: 1,
        technicianId: 'tech-a',
        serviceNameSnapshot: '<script>service()</script>',
        status: 'CONFIRMED',
        startAt: '2099-01-05T09:00:00Z',
        endAt: '2099-01-05T11:00:00Z',
      },
    ],
  });
  const html = render({ ...page, closed: false, ...grid });
  assert.match(html, /<table>/);
  assert.match(html, /Bay 1/);
  assert.match(html, /colspan="2"/);
  assert.match(html, /data-status="CONFIRMED"/);
  assert.match(html, /type="date"/);
  assert.match(html, /&lt;script&gt;service\(\)&lt;\/script&gt;/);
  assert.match(html, /&lt;script&gt;staff\(\)&lt;\/script&gt;/);
  assert.doesNotMatch(html, /<script>/);
});

test('W-29: the closed-day template escapes the reason and omits the open-day grid', () => {
  const html = render({ ...page, closed: true, closureReason: '<script>closed()</script>' });
  assert.match(html, /Garage closed/);
  assert.match(html, /&lt;script&gt;closed\(\)&lt;\/script&gt;/);
  assert.doesNotMatch(html, /<table>|<script>/);
});

test('W-29: shared table and form partials retain existing calls and automatic escaping', () => {
  const html = views.renderString(
    `
    {% from "partials/table.njk" import dataTable %}
    {% from "partials/form.njk" import textField %}
    {{ dataTable('Example', columns, rows, 'Empty') }}
    {{ textField('name', 'Name', values, errors) }}
  `,
    {
      columns: [{ key: 'name', label: 'Name' }],
      rows: [{ name: '<b>Example</b>' }],
      values: { name: 'Example value' },
      errors: {},
    },
  );
  assert.match(html, /&lt;b&gt;Example&lt;\/b&gt;/);
  assert.match(html, /type="text"/);
  assert.match(html, /value="Example value"/);
  assert.doesNotMatch(html, /<b>Example<\/b>/);
});
