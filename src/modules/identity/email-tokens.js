// ERD §1 EMAIL_TOKEN, NFR-SEC-12: every emailed link is random, single-use,
// time-limited and stored only as a hash. The raw value exists only in the email.
import { createHash, randomBytes } from 'node:crypto';

/** A new raw token (32 random bytes, base64url) and the hash to store. */
export function createEmailToken() {
  const token = randomBytes(32).toString('base64url');
  return { token, tokenHash: hashEmailToken(token) };
}

/** SHA-256 of the raw token, as stored in email_token.token_hash. */
export function hashEmailToken(token) {
  return createHash('sha256').update(token).digest('hex');
}
