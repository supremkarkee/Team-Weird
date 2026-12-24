/**
 * T-67.4 W-38 goodwill refund interface regression tests.
 *
 * US-BK-14, BR-27, W-38, F/C-2.3
 */

import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { describe, test } from 'node:test';
import nunjucks from 'nunjucks';

const env = new nunjucks.Environment(
  new nunjucks.FileSystemLoader(['src/views', 'src/modules'], { noCache: true }),
  { autoescape: true },
);

const id = randomUUID();

function createModel() {
  return {
    signedIn: true,
    staffNavigation: [],
    csrfToken: 'synthetic-csrf-token',
    bookingUrl: `/admin/bookings/${id}`,
    goodwillUrl: `/admin/bookings/${id}/goodwill-refund`,
    booking: {
      id,
      day: '2026-12-23',
      serviceName: 'Basic Service',
      appointmentDate: '23 December 2026',
      startTime: '10:00',
      endTime: '11:00',
      durationMinutes: 60,
      bayNumber: 2,
      status: 'COMPLETED',
      statusLabel: 'Completed',
    },
    financials: {
      available: true,
      canRefund: true,
      refundedAmount: '\u00a315.00',
      refundableAmount: '\u00a345.00',
      message: null,
    },
    values: {},
    errors: {},
  };
}

function render(overrides = {}) {
  return env.render('operations/views/goodwill-refund.njk', {
    ...createModel(),
    ...overrides,
  });
}

function refundForm(html) {
  const match = html.match(/<form\b[^>]*class="goodwill-form"[^>]*>[\s\S]*?<\/form>/);

  assert.ok(match, 'Goodwill refund form must exist');

  return match[0];
}

function submitButton(html) {
  const match = refundForm(html).match(/<button[^>]*class="goodwill-submit"[^>]*>/);

  assert.ok(match, 'Refund submission button must exist');

  return match[0];
}

describe('T-67.4 W-38 booking summary rendering', () => {
  test('renders the goodwill refund page title', () => {
    assert.match(render(), /<h1>Goodwill refund<\/h1>/);
  });

  test('renders the selected service', () => {
    assert.match(render(), /Basic Service/);
  });

  test('renders the UK calendar date', () => {
    assert.match(render(), /23 December 2026/);
  });

  test('preserves the machine-readable booking date', () => {
    assert.match(render(), /datetime="2026-12-23"/);
  });

  test('displays the appointment interval and London timezone', () => {
    const html = render();

    assert.match(html, /10:00/);
    assert.match(html, /11:00/);
    assert.match(html, /London time/);
  });

  for (const minutes of [60, 120, 180]) {
    test(`renders ${minutes} minutes of service duration`, () => {
      const model = createModel();

      model.booking.durationMinutes = minutes;

      assert.ok(render(model).includes(`${minutes} minutes`));
    });
  }

  test('displays the allocated service bay', () => {
    assert.match(render(), /Bay 2/);
  });

  for (const [status, label] of [
    ['COMPLETED', 'Completed'],
    ['NO_SHOW', 'No-show'],
    ['UNRESOLVED', 'Unresolved'],
  ]) {
    test(`renders ${status} booking status`, () => {
      const model = createModel();

      model.booking.status = status;
      model.booking.statusLabel = label;

      assert.ok(render(model).includes(label));
    });
  }
});

describe('T-67.4 W-38 refund input controls', () => {
  test('uses POST for the goodwill refund form', () => {
    assert.match(refundForm(render()), /method="post"/);
  });

  test('submits to the selected booking URL', () => {
    assert.ok(refundForm(render()).includes(createModel().goodwillUrl));
  });

  test('includes the CSRF token inside the refund form', () => {
    const form = refundForm(render());

    assert.match(form, /name="_csrf"/);
    assert.match(form, /value="synthetic-csrf-token"/);
  });

  test('requires a positive refund percentage', () => {
    const form = refundForm(render());

    assert.match(form, /name="refundPercent"/);
    assert.match(form, /min="1"/);
    assert.match(form, /max="100"/);
    assert.match(form, /step="1"/);
  });

  test('requires the percentage field', () => {
    assert.match(refundForm(render()), /<input[^>]*name="refundPercent"[^>]*\brequired\b/);
  });

  test('requires an administrator reason', () => {
    assert.match(refundForm(render()), /<textarea[^>]*name="reason"[^>]*\brequired\b/);
  });

  test('limits the reason to 500 characters', () => {
    assert.match(refundForm(render()), /maxlength="500"/);
  });

  test('provides a descriptive confirmation button', () => {
    assert.match(refundForm(render()), /Confirm goodwill refund/);
  });

  test('provides duplicate submission prevention markup', () => {
    assert.match(submitButton(render()), /data-disable-on-submit/);
  });

  test('allows submission when funds and CSRF protection are available', () => {
    assert.doesNotMatch(submitButton(render()), /\bdisabled\b/);
  });

  test('disables submission without a CSRF token', () => {
    assert.match(submitButton(render({ csrfToken: '' })), /\bdisabled\b/);
  });
});

describe('T-67.4 W-38 financial information protection', () => {
  test('displays funds already refunded', () => {
    assert.ok(render().includes('\u00a315.00'));
  });

  test('displays remaining refundable funds', () => {
    assert.ok(render().includes('\u00a345.00'));
  });

  test('disables submission when funds are exhausted', () => {
    const model = createModel();

    model.financials.canRefund = false;
    model.financials.refundableAmount = '\u00a30.00';
    model.financials.message = 'No remaining refundable funds.';

    const html = render(model);

    assert.match(submitButton(html), /\bdisabled\b/);
    assert.match(html, /No remaining refundable funds/);
  });

  test('disables submission when financial information is unavailable', () => {
    const html = render({
      financials: {
        available: false,
        canRefund: false,
        message: 'Refund information is unavailable.',
      },
    });

    assert.match(submitButton(html), /\bdisabled\b/);
    assert.match(html, /Refund information is unavailable/);
  });

  test('does not present unknown amounts as zero', () => {
    const html = render({
      financials: {
        available: false,
        canRefund: false,
        message: 'Refund information is unavailable.',
      },
    });

    assert.ok(!html.includes('\u00a30.00'));
  });

  test('disables financial controls when information is unavailable', () => {
    const form = refundForm(
      render({
        financials: {
          available: false,
          canRefund: false,
        },
      }),
    );

    assert.match(form, /<input[^>]*name="refundPercent"[^>]*\bdisabled\b/);

    assert.match(form, /<textarea[^>]*name="reason"[^>]*\bdisabled\b/);
  });

  test('does not enable submission for inconsistent availability flags', () => {
    const html = render({
      financials: {
        available: false,
        canRefund: true,
      },
    });

    assert.match(submitButton(html), /\bdisabled\b/);
  });

  test('does not expose payment or customer information', () => {
    const model = createModel();

    model.financials.paymentToken = 'private-payment-token';
    model.financials.gatewayTxRef = 'private-gateway-reference';
    model.financials.billingAddress = 'private-billing-address';
    model.booking.adminNote = 'private-administrator-note';

    const html = render(model);

    assert.ok(!html.includes('private-payment-token'));
    assert.ok(!html.includes('private-gateway-reference'));
    assert.ok(!html.includes('private-billing-address'));
    assert.ok(!html.includes('private-administrator-note'));
  });

  for (const field of [
    'amountPence',
    'refundablePence',
    'refundedPence',
    'paymentToken',
    'gatewayTxRef',
    'administratorId',
    'refundDestination',
  ]) {
    test(`does not submit a browser-controlled ${field}`, () => {
      assert.ok(!refundForm(render()).includes(`name="${field}"`));
    });
  }
});

describe('T-67.4 accessible validation feedback', () => {
  function errorPage() {
    return render({
      values: {
        reason: 'Workshop delay',
        refundPercent: '101',
      },
      errors: {
        reason: 'Enter a valid reason.',
        refundPercent: 'Enter a valid percentage.',
      },
    });
  }

  test('provides an accessible error summary', () => {
    assert.match(errorPage(), /role="alert"/);
  });

  test('links the error summary to the reason field', () => {
    assert.match(errorPage(), /href="#field-reason"/);
  });

  test('links the error summary to the percentage field', () => {
    assert.match(errorPage(), /href="#field-refundPercent"/);
  });

  test('associates the percentage error with its input', () => {
    assert.match(
      errorPage(),
      /aria-describedby="goodwill-percentage-hint goodwill-percentage-error"/,
    );
  });

  test('associates the reason error with its textarea', () => {
    assert.match(errorPage(), /aria-describedby="goodwill-reason-hint goodwill-reason-error"/);
  });

  test('marks both invalid fields', () => {
    const fields = refundForm(errorPage()).match(/aria-invalid="true"/g);

    assert.equal(fields.length, 2);
  });

  test('retains the supplied administrator reason', () => {
    assert.match(errorPage(), /Workshop delay/);
  });

  test('retains the supplied refund percentage', () => {
    assert.match(errorPage(), /value="101"/);
  });

  test('does not show validation errors on initial rendering', () => {
    assert.doesNotMatch(refundForm(render()), /aria-invalid="true"/);
  });

  test('associates the confirmation warning with the submit button', () => {
    assert.match(submitButton(render()), /aria-describedby="goodwill-confirmation-warning"/);
  });
});

describe('T-67.4 output escaping and navigation', () => {
  test('escapes service names', () => {
    const model = createModel();

    model.booking.serviceName = '<strong>Untrusted service</strong>';

    const html = render(model);

    assert.ok(!html.includes('<strong>Untrusted service</strong>'));
    assert.ok(html.includes('&lt;strong&gt;'));
  });

  test('escapes retained administrator reasons', () => {
    const html = render({
      values: {
        reason: '<em>Untrusted reason</em>',
      },
    });

    assert.ok(!html.includes('<em>Untrusted reason</em>'));
    assert.ok(html.includes('&lt;em&gt;'));
  });

  test('escapes validation messages', () => {
    const html = render({
      errors: {
        reason: '<strong>Invalid value</strong>',
      },
    });

    assert.ok(!html.includes('<strong>Invalid value</strong>'));
    assert.ok(html.includes('&lt;strong&gt;'));
  });

  test('provides return navigation to booking details', () => {
    assert.ok(render().includes(`href="/admin/bookings/${id}"`));
  });

  test('provides booking search navigation', () => {
    assert.match(render(), /href="\/admin\/bookings"/);
  });

  test('explains original payment destination restrictions', () => {
    assert.match(render(), /Original payment card/);
  });

  test('explains external payment handling', () => {
    assert.match(render(), /External payments/);
  });

  test('explains refund allocation', () => {
    assert.match(render(), /Payment allocation/);
  });

  test('explains audit and credit note behaviour', () => {
    assert.match(render(), /Audit and credit notes/);
  });
});

describe('T-67.4 W-38 financial snapshot presentation', () => {
  function financialModel(overrides = {}) {
    return {
      available: true,
      canRefund: true,
      collectedAmount: '\u00a360.00',
      refundedAmount: '\u00a312.00',
      pendingAmount: '\u00a36.00',
      refundableAmount: '\u00a342.00',
      expectedRefundablePence: 4200,
      hasPendingRefund: true,
      message: null,
      ...overrides,
    };
  }

  test('displays the original gateway collection amount', () => {
    const html = render({
      financials: financialModel(),
    });

    assert.match(html, /Originally collected through the gateway/);
    assert.ok(html.includes('\u00a360.00'));
  });

  test('displays the previous successful refund amount', () => {
    const html = render({
      financials: financialModel(),
    });

    assert.match(html, /Already refunded/);
    assert.ok(html.includes('\u00a312.00'));
  });

  test('displays pending refund obligations separately', () => {
    const html = render({
      financials: financialModel(),
    });

    assert.match(html, /Pending refunds/);
    assert.ok(html.includes('\u00a36.00'));
  });

  test('displays the authoritative remaining refundable amount', () => {
    const html = render({
      financials: financialModel(),
    });

    assert.ok(html.includes('\u00a342.00'));
  });

  test('includes the expected refundable balance as a hidden field', () => {
    const html = render({
      financials: financialModel(),
    });

    assert.match(
      refundForm(html),
      /<input\s+type="hidden"\s+name="expectedRefundablePence"\s+value="4200"\s*>/,
    );
  });

  test('includes exactly one financial comparison field', () => {
    const form = refundForm(
      render({
        financials: financialModel(),
      }),
    );

    assert.equal((form.match(/name="expectedRefundablePence"/g) ?? []).length, 1);
  });

  test('preserves CSRF protection alongside the financial snapshot', () => {
    const form = refundForm(
      render({
        financials: financialModel(),
      }),
    );

    assert.match(form, /name="_csrf"/);
    assert.match(form, /synthetic-csrf-token/);
    assert.match(form, /name="expectedRefundablePence"/);
  });

  test('uses integer pence rather than formatted currency in the snapshot', () => {
    const form = refundForm(
      render({
        financials: financialModel(),
      }),
    );

    assert.match(form, /name="expectedRefundablePence"\s+value="4200"/);

    assert.doesNotMatch(form, /name="expectedRefundablePence"\s+value="\u00a3/);
  });

  test('preserves a zero refundable snapshot', () => {
    const form = refundForm(
      render({
        financials: financialModel({
          expectedRefundablePence: 0,
          refundableAmount: '\u00a30.00',
          canRefund: false,
        }),
      }),
    );

    assert.match(form, /name="expectedRefundablePence"\s+value="0"/);
  });

  test('omits the snapshot when financial information is unavailable', () => {
    const form = refundForm(
      render({
        financials: {
          available: false,
          canRefund: false,
          message: 'Refund information unavailable.',
        },
      }),
    );

    assert.doesNotMatch(form, /name="expectedRefundablePence"/);
  });

  test('does not manufacture an absent financial snapshot', () => {
    const financials = financialModel();

    delete financials.expectedRefundablePence;

    const form = refundForm(render({ financials }));

    assert.doesNotMatch(form, /name="expectedRefundablePence"/);
  });

  test('ignores financial values supplied through retained form fields', () => {
    const form = refundForm(
      render({
        financials: financialModel(),
        values: {
          expectedRefundablePence: '999999',
          refundablePence: '999999',
          amountPence: '999999',
        },
      }),
    );

    assert.match(form, /name="expectedRefundablePence"\s+value="4200"/);

    assert.doesNotMatch(form, /999999/);
  });

  test('displays explicit pending refund guidance', () => {
    const html = render({
      financials: financialModel(),
    });

    assert.match(html, /Refund pending/);
    assert.match(html, /Do not submit the same refund again/);
  });

  test('suppresses pending guidance when no unfinished refund exists', () => {
    const html = render({
      financials: financialModel({
        hasPendingRefund: false,
        pendingAmount: '\u00a30.00',
      }),
    });

    assert.doesNotMatch(html, /Do not submit the same refund again/);
  });

  test('provides accessible pending refund status information', () => {
    const html = render({
      financials: financialModel(),
    });

    assert.match(html, /role="status">[\s\S]*?<strong>Refund pending<\/strong>/);
  });

  test('does not expose payment destination or gateway controls', () => {
    const form = refundForm(
      render({
        financials: financialModel(),
      }),
    );

    for (const field of [
      'paymentToken',
      'gatewayReference',
      'refundDestination',
      'amountPence',
      'collectedPence',
      'refundablePence',
      'refundPendingPence',
    ]) {
      assert.equal(form.includes(`name="${field}"`), false);
    }
  });
});
