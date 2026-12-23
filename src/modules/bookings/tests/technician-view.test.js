import assert from 'node:assert/strict';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import nunjucks from 'nunjucks';

const here = path.dirname(fileURLToPath(import.meta.url));
const views = nunjucks.configure(
  [path.resolve(here, '../../../views'), path.resolve(here, '../../../modules')],
  { autoescape: true },
);
const job = {
  id: '00000000-0000-4000-8000-000000000001',
  day: '2099-01-05',
  startLabel: '09:00',
  endLabel: '10:00',
  bayNumber: 1,
  serviceName: 'Synthetic service',
  registration: 'EX09ABC',
  statusLabel: 'confirmed',
  fuelType: 'ELECTRIC',
  vehicle: { make: 'Synthetic', model: 'EV', manufactureYear: 2025, transmission: 'AUTOMATIC' },
};

test('W-26: the real list template highlights fuel, escapes content and ignores money fields', () => {
  const html = views.render('bookings/views/technician-jobs.njk', {
    page: {
      day: job.day,
      timeZone: 'Europe/London',
      jobs: [
        {
          ...job,
          serviceName: '<script>service()</script>',
          balanceStatus: 'PRIVATE_BALANCE',
          gatewayPaymentToken: 'PRIVATE_TOKEN',
        },
      ],
    },
    values: { day: job.day, status: '' },
    errors: {},
    statusOptions: ['', 'CONFIRMED'],
    statusLabels: { '': 'All statuses', CONFIRMED: 'Confirmed' },
  });
  assert.match(html, /<strong>Fuel type: ELECTRIC<\/strong>/);
  assert.match(html, /&lt;script&gt;service\(\)&lt;\/script&gt;/);
  assert.match(html, new RegExp(`/jobs/${job.id}`));
  assert.match(html, /All statuses/);
  assert.doesNotMatch(html, /<script>|PRIVATE_BALANCE|PRIVATE_TOKEN/);
});

test('US-BK-09: the read-only template escapes admin notes and visibly identifies missing fuel information', () => {
  const admin = views.render('bookings/views/technician-job.njk', {
    job: {
      ...job,
      vehicle: null,
      fuelType: null,
      registration: null,
      adminNote: '<script>note()</script> DIESEL',
    },
    timeZone: 'Europe/London',
  });
  assert.match(admin, /Vehicle and fuel information/);
  assert.match(admin, /&lt;script&gt;note\(\)&lt;\/script&gt; DIESEL/);
  assert.doesNotMatch(admin, /<script>|Complete job|balanceStatus/);
  const missing = views.render('bookings/views/technician-job.njk', {
    job: { ...job, vehicle: null, fuelType: null },
    timeZone: 'Europe/London',
  });
  assert.match(missing, /<strong>Fuel type unavailable<\/strong>/);
});

test('W-26: existing selectField calls retain their labels and optional labels remain escaped', () => {
  const html = views.renderString(
    `
    {% from "partials/form.njk" import selectField %}
    {{ selectField('fuelType', 'Fuel type', ['', 'HYBRID'], values, errors) }}
    {{ selectField('status', 'Status', ['', 'CONFIRMED'], values, errors, labels) }}
  `,
    {
      values: { fuelType: 'HYBRID', status: '' },
      errors: {},
      labels: { '': 'All statuses', CONFIRMED: '<b>Confirmed</b>' },
    },
  );
  assert.match(html, /Select an option/);
  assert.match(html, /value="HYBRID"\s+selected[^>]*>Hybrid/);
  assert.match(html, /All statuses/);
  assert.match(html, /&lt;b&gt;Confirmed&lt;\/b&gt;/);
  assert.doesNotMatch(html, /<b>Confirmed<\/b>/);
});
