import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { inspect } from 'node:util';
import { test } from 'node:test';
import { createTokenCrypto } from '../crypto.js';

const tokenEncryptionKey = randomBytes(32).toString('hex');
const crypto = createTokenCrypto({ tokenEncryptionKey });
const token = 'tok_synthetic_test_token';

test('T-21.1 / NFR-SEC-12: token round-trip uses a versioned authenticated ciphertext', () => {
  const stored = crypto.encryptToken(token);
  const [version, iv, tag, ciphertext] = stored.split('.');
  assert.equal(version, 'v1');
  assert.equal(Buffer.from(iv, 'base64url').length, 12);
  assert.equal(Buffer.from(tag, 'base64url').length, 16);
  assert.equal(Buffer.from(ciphertext, 'base64url').length, Buffer.byteLength(token));
  assert.equal(stored.includes(token), false);
  assert.equal(crypto.decryptToken(stored), token);
});

test('T-21.1 / NFR-SEC-12: encrypting the same token uses a fresh IV every time', () => {
  const encrypted = Array.from({ length: 32 }, () => crypto.encryptToken(token));
  assert.equal(new Set(encrypted.map((value) => value.split('.')[1])).size, encrypted.length);
  for (const value of encrypted) assert.equal(crypto.decryptToken(value), token);
});

for (const part of [1, 2, 3]) {
  test(`T-21.1 / NFR-SEC-12: tampering with ciphertext component ${part} is rejected`, () => {
    const parts = crypto.encryptToken(token).split('.');
    const changed = Buffer.from(parts[part], 'base64url');
    changed[0] ^= 1;
    parts[part] = changed.toString('base64url');
    assert.throws(() => crypto.decryptToken(parts.join('.')), { code: 'TOKEN_DECRYPTION_FAILED' });
  });
}

test('T-21.1 / NFR-SEC-11/12: a different key cannot decrypt a stored token', () => {
  const other = createTokenCrypto({ tokenEncryptionKey: randomBytes(32).toString('hex') });
  assert.throws(() => other.decryptToken(crypto.encryptToken(token)), {
    code: 'TOKEN_DECRYPTION_FAILED',
  });
});

test('T-21.1 / NFR-SEC-12: malformed, truncated and unversioned values fail closed', () => {
  const stored = crypto.encryptToken(token);
  for (const invalid of [
    null,
    undefined,
    '',
    token,
    'v2' + stored.slice(2),
    stored.slice(0, -3),
    stored + '.extra',
    'v1.A.A.A',
    stored.replace('.', '.='),
  ]) {
    assert.throws(() => crypto.decryptToken(invalid), { code: 'TOKEN_DECRYPTION_FAILED' });
  }
});

test('T-21.1 / NFR-SEC-11: missing or malformed keys are refused without fallback', () => {
  for (const invalid of [undefined, null, '', 'a'.repeat(63), 'a'.repeat(66), 'z'.repeat(64)]) {
    assert.throws(() => createTokenCrypto({ tokenEncryptionKey: invalid }), TypeError);
  }
  for (const invalid of [undefined, null, '', 42]) {
    assert.throws(() => crypto.encryptToken(invalid), TypeError);
  }
});

test('T-21.1 / NFR-SEC-11/12: errors and helper inspection exclude sensitive values', () => {
  const stored = crypto.encryptToken(token);
  let failure;
  try {
    crypto.decryptToken(stored + '.invalid');
  } catch (error) {
    failure = error;
  }
  const visible = inspect({ failure, crypto }, { depth: 5 });
  for (const sensitive of [token, tokenEncryptionKey, stored]) {
    assert.equal(visible.includes(sensitive), false);
  }
});
