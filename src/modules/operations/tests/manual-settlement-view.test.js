import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { describe, test } from 'node:test';

import nunjucks from 'nunjucks';

const env = nunjucks.configure(['src/views', 'src/modules'], {
  autoescape: true,
  noCache: true,
});

function fixture() {
  const id = randomUUID();

  return {
    signedIn: true,
    staffNavigation: [],
    csrfToken: 'synthetic-csrf-token',
    bookingUrl: `/admin/bookings/${id}`,
    settlementUrl: `/admin/bookings/${id}/manual-settlement`,
    paymentsUrl: '/admin/payments',
    processingAvailable: false,
    settlement: {
      bookingId: id,
      serviceName: 'Basic Service',
      appointmentDate: '28 December 2026',
      startTime: '11:00',
      endTime: '12:00',
      bayNumber: 2,
      balanceLabel: 'Outstanding',
      outstandingAmount: '\u00a354.00',
    },
    values: {},
    errors: {},
  };
}

function render(data = fixture()) {
  return env.render('operations/views/manual-settlement.njk', data);
}

function settlementForm(html) {
  const match = html.match(/<form\b[^>]*class="manual-settlement-form"[^>]*>[\s\S]*?<\/form>/);

  assert.ok(match);

  return match[0];
}

describe('T-68.4 manual settlement interface', () => {
  test('renders the administrator settlement heading', () => {
    assert.match(render(), /<h1>Record manual settlement<\/h1>/);
  });

  test('renders the booked service and appointment date', () => {
    const html = render();

    assert.match(html, /Basic Service/);
    assert.match(html, /28 December 2026/);
  });

  test('renders appointment times in London time', () => {
    const html = render();

    assert.match(html, /11:00/);
    assert.match(html, /12:00/);
    assert.match(html, /London time/);
  });

  test('renders the assigned service bay', () => {
    assert.match(render(), /Bay 2/);
  });

  test('displays the outstanding amount and balance status', () => {
    const html = render();

    assert.ok(html.includes('\u00a354.00'));
    assert.match(html, /Outstanding balance/);
    assert.match(html, /Outstanding/);
  });

  test('displays the submitted booking-specific action', () => {
    const data = fixture();
    const form = settlementForm(render(data));

    assert.ok(form.includes(`action="${data.settlementUrl}"`));

    assert.match(form, /method="post"/);
  });

  test('provides payment queue navigation when the dashboard URL is supplied', () => {
    const html = render();

    assert.match(html, /href="\/admin\/payments"/);
    assert.match(html, /Cancel and return to payments/);
  });

  test('provides navigation to the original booking', () => {
    const data = fixture();

    assert.ok(render(data).includes(`href="${data.bookingUrl}"`));
  });
});

describe('T-68.4 settlement form protection', () => {
  test('renders the session CSRF token within the settlement form', () => {
    const form = settlementForm(render());

    assert.match(form, /name="_csrf"/);
    assert.match(form, /synthetic-csrf-token/);
  });

  test('requires the external reference', () => {
    const form = settlementForm(render());

    assert.match(form, /<input\b[^>]*name="externalReference"[^>]*\brequired\b[^>]*>/);
  });

  test('provides an explicit reference label', () => {
    assert.match(render(), /for="field-externalReference"/);
  });

  test('provides reference privacy guidance', () => {
    assert.match(render(), /Do not enter card numbers/);
  });

  test('disables settlement while processing is unavailable', () => {
    const form = settlementForm(render());

    assert.match(form, /<button\b[^>]*\bdisabled\b[^>]*>/);

    assert.match(form, /<input\b[^>]*name="externalReference"[^>]*\bdisabled\b[^>]*>/);
  });

  test('explains unavailable settlement processing', () => {
    const html = render();

    assert.match(html, /Settlement processing is unavailable/);
    assert.match(html, /No settlement has been recorded/);
  });

  test('disables settlement when the CSRF token is missing', () => {
    const data = fixture();

    data.processingAvailable = true;
    data.csrfToken = '';

    const html = render(data);

    assert.match(html, /Unable to verify this form/);

    assert.match(settlementForm(html), /<button\b[^>]*\bdisabled\b[^>]*>/);
  });

  test('enables controls only with processing and a CSRF token', () => {
    const data = fixture();

    data.processingAvailable = true;

    const form = settlementForm(render(data));

    assert.doesNotMatch(form, /\bdisabled\b/);
    assert.match(form, /Confirm manual settlement/);
  });

  test('does not expose editable financial or identity fields', () => {
    const form = settlementForm(render());

    for (const field of [
      'amountPence',
      'balancePence',
      'processedBy',
      'administratorId',
      'paymentToken',
      'gatewayReference',
      'balanceStatus',
      'bookingId',
    ]) {
      assert.ok(!form.includes(`name="${field}"`));
    }
  });
});

describe('T-68.4 accessible settlement validation', () => {
  function invalidForm() {
    const data = fixture();

    data.processingAvailable = true;

    data.values = {
      externalReference: 'RECEIPT-107',
    };

    data.errors = {
      externalReference: 'Enter a valid payment reference.',
    };

    return render(data);
  }

  test('renders an accessible error summary', () => {
    assert.match(invalidForm(), /role="alert"/);
  });

  test('links the error summary to the reference input', () => {
    assert.match(invalidForm(), /href="#field-externalReference"/);
  });

  test('marks the reference input as invalid', () => {
    assert.match(invalidForm(), /aria-invalid="true"/);
  });

  test('associates the error with the input', () => {
    const html = invalidForm();

    assert.match(html, /id="settlement-reference-error"/);

    assert.match(html, /aria-describedby="[^"]*settlement-reference-error[^"]*"/);
  });

  test('retains the submitted external reference', () => {
    assert.match(invalidForm(), /value="RECEIPT-107"/);
  });

  test('does not mark the initial form as invalid', () => {
    const form = settlementForm(render());

    assert.doesNotMatch(form, /aria-invalid="true"/);
  });
});

describe('T-68.4 settlement escaping and financial guidance', () => {
  test('escapes service descriptions', () => {
    const data = fixture();

    data.settlement.serviceName = '<strong>Example</strong>';

    const html = render(data);

    assert.ok(!html.includes('<strong>Example</strong>'));
    assert.ok(html.includes('&lt;strong&gt;'));
  });

  test('escapes retained external references', () => {
    const data = fixture();

    data.values.externalReference = '<em>Example</em>';

    const html = render(data);

    assert.ok(!html.includes('<em>Example</em>'));
    assert.ok(html.includes('&lt;em&gt;'));
  });

  test('escapes validation messages', () => {
    const data = fixture();

    data.errors.externalReference = '<strong>Error</strong>';

    const html = render(data);

    assert.ok(!html.includes('<strong>Error</strong>'));
    assert.ok(html.includes('&lt;strong&gt;'));
  });

  test('explains that no card charge is performed', () => {
    assert.match(render(), /does not charge the customer/);
  });

  test('explains successful balance invoice generation', () => {
    assert.match(render(), /issues a balance invoice/);
  });

  test('provides administrator accountability guidance', () => {
    assert.match(render(), /Administrator accountability/);
  });

  test('explains external refund restrictions', () => {
    assert.match(render(), /cannot\s+be refunded through the payment gateway/);
  });

  test('provides a warning before confirmation', () => {
    assert.match(render(), /Before you confirm/);
  });
});
