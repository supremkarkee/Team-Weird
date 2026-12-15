// The gateway's own card page (W-13's "card entry area clearly belonging to the
// payment gateway", BR-22). Plain HTML, no scripts, every value escaped.

const ESCAPES = { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' };
const escape = (value) => String(value).replace(/[&<>"']/g, (c) => ESCAPES[c]);

export const formatPence = (pence) =>
  `£${(pence / 100).toLocaleString('en-GB', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;

function layout(title, body) {
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${escape(title)} · MockPay</title>
<link rel="stylesheet" href="/static/pay.css">
</head>
<body>
<header><strong>MockPay</strong> <span>Test payment gateway · not a real payment</span></header>
<main>
${body}
</main>
</body>
</html>`;
}

/**
 * @param {{ session: { id: string, amountPence: number, reference: string|null },
 *   errors?: Record<string, string>, values?: { expiry?: string } }} p
 */
export function cardPage({ session, errors = {}, values = {} }) {
  const field = (name, label, attrs) => `
  <label for="${name}">${label}</label>
  ${errors[name] ? `<p class="error" id="${name}-error">${escape(errors[name])}</p>` : ''}
  <input id="${name}" name="${name}" ${attrs}${errors[name] ? ` aria-describedby="${name}-error"` : ''}>`;

  return layout(
    'Pay',
    `<h1>Pay ${escape(formatPence(session.amountPence))}</h1>
${session.reference ? `<p>Reference: ${escape(session.reference)}</p>` : ''}
<form method="post" action="/pay/${escape(session.id)}" autocomplete="off" novalidate>
  ${field('cardNumber', 'Card number', 'inputmode="numeric" autocomplete="cc-number" maxlength="23"')}
  ${field('expiry', 'Expiry (MM/YY)', `autocomplete="cc-exp" maxlength="7" value="${escape(values.expiry ?? '')}"`)}
  ${field('cvc', 'Security code', 'inputmode="numeric" autocomplete="cc-csc" maxlength="4"')}
  <button type="submit" name="action" value="pay">Pay ${escape(formatPence(session.amountPence))}</button>
  <button type="submit" name="action" value="cancel" formnovalidate>Cancel and go back</button>
</form>`,
  );
}

export function messagePage(title, message) {
  return layout(title, `<h1>${escape(title)}</h1>\n<p>${escape(message)}</p>`);
}

export const STYLESHEET = `body{font-family:system-ui,sans-serif;margin:0;background:#f4f6fb;color:#1b1f2a}
header{background:#3b2f8f;color:#fff;padding:12px 20px}header span{opacity:.8;margin-left:8px;font-size:.9em}
main{max-width:420px;margin:32px auto;background:#fff;padding:24px;border-radius:8px}
label{display:block;margin-top:14px;font-weight:600}input{width:100%;padding:8px;font-size:1em;box-sizing:border-box}
button{margin-top:18px;padding:10px 14px;font-size:1em;width:100%}.error{color:#b00020;margin:4px 0}`;
