// ERD §5 requirement 7: server-to-server calls are signed with the shared
// GATEWAY_SECRET, and so is the redirect back to the app.
import { createHash, createHmac, timingSafeEqual } from 'node:crypto';

/** Requests older or newer than this are refused, so a captured one can't be replayed later. */
export const MAX_SKEW_SECONDS = 300;

export const TIMESTAMP_HEADER = 'x-gateway-timestamp';
export const SIGNATURE_HEADER = 'x-gateway-signature';

const sha256 = (text) => createHash('sha256').update(text).digest('hex');
const hmac = (secret, text) => createHmac('sha256', secret).update(text).digest('hex');

/**
 * Signature for one request: HMAC-SHA256 over
 * `<timestamp>.<METHOD>.<path with query>.<sha256 of the raw body>`.
 * @param {{ secret: string, timestamp: number, method: string, path: string, body?: string }} p
 */
export function signRequest({ secret, timestamp, method, path, body = '' }) {
  return hmac(secret, `${timestamp}.${method.toUpperCase()}.${path}.${sha256(body)}`);
}

/** Constant-time comparison of two hex signatures. */
export function sameSignature(a, b) {
  if (typeof a !== 'string' || typeof b !== 'string' || !/^[0-9a-f]{64}$/.test(a)) return false;
  const x = Buffer.from(a, 'hex');
  const y = Buffer.from(b, 'hex');
  return x.length === y.length && timingSafeEqual(x, y);
}

/**
 * True if the request carries a valid, fresh signature.
 * @param {{ secret: string, nowSeconds: number, method: string, path: string, body: string,
 *   timestamp: string|undefined, signature: string|undefined }} p
 */
export function verifyRequest({ secret, nowSeconds, method, path, body, timestamp, signature }) {
  if (typeof timestamp !== 'string' || !/^\d{1,12}$/.test(timestamp)) return false;
  if (Math.abs(nowSeconds - Number(timestamp)) > MAX_SKEW_SECONDS) return false;
  return sameSignature(signature, signRequest({ secret, timestamp, method, path, body }));
}

/**
 * Signature on the browser's return to the app:
 * HMAC-SHA256 over `<timestamp>.RETURN.<sessionId>.<status>`.
 */
export function signReturn({ secret, timestamp, sessionId, status }) {
  return hmac(secret, `${timestamp}.RETURN.${sessionId}.${status}`);
}

/** For the app (T-21): check the `ts` and `sig` query parameters on the return URL. */
export function verifyReturn({ secret, nowSeconds, sessionId, status, timestamp, signature }) {
  if (typeof timestamp !== 'string' || !/^\d{1,12}$/.test(timestamp)) return false;
  if (Math.abs(nowSeconds - Number(timestamp)) > MAX_SKEW_SECONDS) return false;
  return sameSignature(signature, signReturn({ secret, timestamp, sessionId, status }));
}
