import assert from 'node:assert/strict';
import test from 'node:test';
import { sendMail } from '../src/shared/mail.js';

test('sendMail logs recipient and subject but not the email body', async () => {
  const originalInfo = console.info;
  const logged = [];

  console.info = (...args) => logged.push(args);
  try {
    await sendMail({
      to: 'customer@example.test',
      subject: 'Verification code',
      text: 'The secret code is 123456.',
    });
  } finally {
    console.info = originalInfo;
  }

  assert.deepEqual(logged, [
    [
      '[mail stub] Email would be sent',
      { to: 'customer@example.test', subject: 'Verification code' },
    ],
  ]);
  assert.equal(JSON.stringify(logged).includes('123456'), false);
});

test('sendMail rejects invalid input', async () => {
  await assert.rejects(sendMail(null), TypeError);
});
