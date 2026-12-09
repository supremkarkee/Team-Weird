import assert from 'node:assert/strict';
import test from 'node:test';
import { consumeFlash, setFlash } from '../src/shared/flash.js';

test('setFlash queues messages and consumeFlash returns them once', () => {
  const req = { session: {} };

  setFlash(req, 'success', 'Vehicle added.');
  setFlash(req, 'info', 'Profile updated.');

  assert.deepEqual(consumeFlash(req), [
    { type: 'success', message: 'Vehicle added.' },
    { type: 'info', message: 'Profile updated.' },
  ]);
  assert.deepEqual(consumeFlash(req), []);
});

test('setFlash requires a session', () => {
  assert.throws(
    () => setFlash({}, 'success', 'Vehicle added.'),
    /session is required/i,
  );
});

test('consumeFlash returns an empty list when there is no session', () => {
  assert.deepEqual(consumeFlash({}), []);
});
