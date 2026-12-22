// ERD §1 EMAIL_TOKEN, NFR-SEC-12: every emailed link is random, single-use,
// time-limited and stored only as a hash. The raw value exists only in the email.
import { createHash, randomBytes, randomInt } from 'node:crypto';
import { hash, verify, argon2id } from 'argon2';

/** A new raw token (32 random bytes, base64url) and the hash to store. */
export function createEmailToken() {
  const token = randomBytes(32).toString('base64url');
  return { token, tokenHash: hashEmailToken(token) };
}

/** SHA-256 of the raw token, as stored in email_token.token_hash. */
export function hashEmailToken(token) {
  return createHash('sha256').update(token).digest('hex');
}

/**
 * NFR-SEC-07, US-AUTH-03: a staff sign-in code is 6 random digits from the system's
 * secure random source. Only an Argon2id hash is stored: it has its own random salt, so
 * two users with the same code never share a hash, and a leaked hash is slow to guess.
 * @returns {Promise<{ code: string, codeHash: string }>}
 */
export async function createSignInCode() {
  const code = String(randomInt(0, 1_000_000)).padStart(6, '0');
  return { code, codeHash: await hash(code, { type: argon2id }) };
}

/** True if `code` is the one stored as `codeHash`. A malformed hash never matches. */
export async function signInCodeMatches(codeHash, code) {
  try {
    return await verify(codeHash, code);
  } catch {
    return false;
  }
}
