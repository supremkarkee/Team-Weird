// T-21.1, NFR-SEC-11/12: reversible authenticated encryption for gateway tokens.
import { createCipheriv, createDecipheriv, createSecretKey, randomBytes } from 'node:crypto';

const AAD = Buffer.from('vehicle-service:gateway-token:v1', 'utf8');

const invalidCiphertext = () =>
  Object.assign(new Error('Gateway token could not be decrypted'), {
    code: 'TOKEN_DECRYPTION_FAILED',
  });

/**
 * Create token helpers from shared config; never pass a password or gateway secret.
 * No environment/config reads or key generation happen at module import time.
 * @param {object} config Shared config (or synthetic config in tests).
 * @param {string} config.tokenEncryptionKey TOKEN_ENCRYPTION_KEY: exactly 64 hex characters (32 random bytes).
 * @returns {{encryptToken: (token: string) => string, decryptToken: (stored: string) => string}}
 */
export function createTokenCrypto({ tokenEncryptionKey }) {
  if (typeof tokenEncryptionKey !== 'string' || !/^[0-9a-fA-F]{64}$/.test(tokenEncryptionKey)) {
    throw new TypeError('TOKEN_ENCRYPTION_KEY must encode exactly 32 bytes as hex');
  }
  const key = createSecretKey(Buffer.from(tokenEncryptionKey, 'hex'));

  function encryptToken(token) {
    if (typeof token !== 'string' || token.length === 0) {
      throw new TypeError('A non-empty gateway token is required');
    }
    const iv = randomBytes(12);
    const cipher = createCipheriv('aes-256-gcm', key, iv, { authTagLength: 16 });
    cipher.setAAD(AAD);
    const ciphertext = Buffer.concat([cipher.update(token, 'utf8'), cipher.final()]);
    return [
      'v1',
      iv.toString('base64url'),
      cipher.getAuthTag().toString('base64url'),
      ciphertext.toString('base64url'),
    ].join('.');
  }

  function decryptToken(stored) {
    try {
      if (typeof stored !== 'string') throw invalidCiphertext();
      const [version, ...parts] = stored.split('.');
      if (version !== 'v1' || parts.length !== 3) throw invalidCiphertext();
      const buffers = parts.map((part) => {
        if (!/^[A-Za-z0-9_-]+$/.test(part)) throw invalidCiphertext();
        const buffer = Buffer.from(part, 'base64url');
        if (buffer.toString('base64url') !== part) throw invalidCiphertext();
        return buffer;
      });
      const [iv, tag, ciphertext] = buffers;
      if (iv.length !== 12 || tag.length !== 16 || ciphertext.length === 0)
        throw invalidCiphertext();
      const decipher = createDecipheriv('aes-256-gcm', key, iv, { authTagLength: 16 });
      decipher.setAAD(AAD);
      decipher.setAuthTag(tag);
      // No plaintext is returned until final() authenticates the complete value.
      return Buffer.concat([decipher.update(ciphertext), decipher.final()]).toString('utf8');
    } catch {
      // Never attach ciphertext, token, key, or the native error as a cause.
      throw invalidCiphertext();
    }
  }

  return Object.freeze({ encryptToken, decryptToken });
}
