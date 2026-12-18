// T-27.1: real email sending (US-AUTH-01, NFR-SEC-11). No network: the tests use
// an injected transport, or nodemailer's own stream transport to build the real message.
import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import nodemailer from 'nodemailer';

process.env.APP_BASE_URL ??= 'http://app.localhost:3000';
process.env.STAFF_BASE_URL ??= 'http://staff.localhost:3000';
process.env.DATABASE_URL ??= 'postgres://localhost:5432/test';
process.env.SESSION_SECRET ??= 'test-only-session-value';

const { appLink, buildLink, createMailer, MailError, sendMail, staffLink } =
  await import('../src/shared/mail.js');

const FROM = 'Garage <no-reply@garage.test>';
const EMAIL = {
  to: 'customer@example.test',
  subject: 'Verify your email',
  text: 'Open this link: http://app.localhost:3000/verify-email?token=abc123',
};

function fakeTransport() {
  const sent = [];
  return { sent, sendMail: async (message) => sent.push(message) };
}

describe('email links', () => {
  test('US-AUTH-01 AC1: email links use the configured portal address, never the request', () => {
    assert.equal(
      appLink('/verify-email', { token: 'abc123' }),
      new URL('/verify-email?token=abc123', process.env.APP_BASE_URL).href,
    );
    assert.equal(
      staffLink('/activate', { token: 'xyz' }),
      new URL('/activate?token=xyz', process.env.STAFF_BASE_URL).href,
    );
  });

  test('US-AUTH-01 AC1: link parameters are encoded, so a token cannot add its own', () => {
    assert.equal(
      buildLink('http://app.localhost:3000', '/reset-password', { token: 'a&next=//evil' }),
      'http://app.localhost:3000/reset-password?token=a%26next%3D%2F%2Fevil',
    );
  });

  test('US-AUTH-01 AC1: an email link can never point at another website', () => {
    const base = 'http://app.localhost:3000';
    for (const path of [
      'https://evil.example/verify',
      '//evil.example/verify',
      '/\\evil.example',
      'verify-email',
      '/verify\r\nX: y',
      undefined,
    ]) {
      assert.throws(() => buildLink(base, path), TypeError, String(path));
    }
    assert.throws(() => buildLink('javascript:alert(1)', '/x'), TypeError);
    assert.throws(() => buildLink('http://user:pass@app.localhost', '/x'), TypeError);
    assert.throws(() => buildLink(base, '/x', { token: 42 }), TypeError);
  });
});

describe('sending', () => {
  test('US-AUTH-01 AC1: sends one plain-text email from MAIL_FROM', async () => {
    const transport = fakeTransport();
    const mailer = createMailer({ from: FROM, transport });
    await mailer.send({ ...EMAIL, html: '<b>x</b>', cc: 'x@y.z' });
    assert.deepEqual(transport.sent, [{ from: FROM, ...EMAIL }]);
  });

  test('US-AUTH-01 AC1: nodemailer builds the real message with the link', async () => {
    const stream = nodemailer.createTransport({ streamTransport: true, buffer: true });
    let raw = '';
    const transport = {
      sendMail: async (message) => {
        raw = (await stream.sendMail(message)).message.toString();
      },
    };
    await createMailer({ from: FROM, transport }).send(EMAIL);
    assert.match(raw, /^From: Garage <no-reply@garage\.test>\r?$/m);
    assert.match(raw, /^To: customer@example\.test\r?$/m);
    assert.match(raw, /^Subject: Verify your email\r?$/m);
    assert.match(raw, /verify-email\?token=(3D)?abc123/); // =3D if quoted-printable
  });

  test('NFR-SEC-02: header injection and invalid emails are refused before sending', async () => {
    const transport = fakeTransport();
    const mailer = createMailer({ from: FROM, transport });
    const bad = [
      null,
      [],
      { ...EMAIL, to: 'a@example.test, b@example.test' },
      { ...EMAIL, to: 'a@example.test\r\nBcc: b@example.test' },
      { ...EMAIL, to: 'Someone <a@example.test>' },
      { ...EMAIL, subject: 'Hi\r\nBcc: b@example.test' },
      { ...EMAIL, subject: '' },
      { ...EMAIL, subject: 'x'.repeat(201) },
      { ...EMAIL, text: '' },
      { ...EMAIL, text: undefined },
    ];
    for (const email of bad) {
      await assert.rejects(mailer.send(email), TypeError, JSON.stringify(email));
    }
    assert.equal(transport.sent.length, 0);
  });

  test('NFR-SEC-13: a failed send gives a generic error with no SMTP details', async () => {
    const transport = {
      sendMail: async () => {
        throw new Error('550 mailbox customer@example.test unavailable at mail:1025');
      },
    };
    const error = await createMailer({ from: FROM, transport })
      .send(EMAIL)
      .then(
        () => null,
        (err) => err,
      );
    assert.ok(error instanceof MailError);
    assert.equal(error.message, 'Email could not be sent');
    assert.equal(error.cause, undefined);
    assert.doesNotMatch(JSON.stringify({ ...error, message: error.message }), /customer|550|1025/);
  });

  test('CONTRIBUTING §7.8: the email body and code are never logged', async () => {
    const calls = [];
    const names = ['log', 'info', 'warn', 'error'];
    const original = Object.fromEntries(names.map((name) => [name, console[name]]));
    for (const name of names) console[name] = (...args) => calls.push(args);
    try {
      await createMailer({ from: FROM, transport: fakeTransport() }).send({
        ...EMAIL,
        text: 'Your sign-in code is 123456.',
      });
    } finally {
      Object.assign(console, original);
    }
    assert.equal(JSON.stringify(calls).includes('123456'), false);
  });

  test('NFR-SEC-11: missing or unsafe mail configuration fails closed', () => {
    assert.throws(() => createMailer({ transport: fakeTransport() }), TypeError);
    assert.throws(
      () => createMailer({ from: 'x@y.test\r\nBcc: z@y.test', transport: fakeTransport() }),
      TypeError,
    );
    assert.throws(() => createMailer({ from: FROM, port: 1025 }), TypeError);
    assert.throws(() => createMailer({ from: FROM, host: 'mail', port: Number('x') }), TypeError);
  });

  test('NFR-SEC-02: sendMail rejects invalid input', async () => {
    await assert.rejects(sendMail(null), TypeError);
  });
});
