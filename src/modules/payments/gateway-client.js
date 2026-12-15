// T-21.1: the app's sole gateway HTTP boundary. Protocol: gateway/README.md.
import { createHash, createHmac, timingSafeEqual } from 'node:crypto';
import { isInTransaction } from '../../shared/transaction-context.js';

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const GATEWAY_ID = /^[A-Za-z0-9_-]{8,64}$/;
const TYPES = ['DEPOSIT', 'BALANCE', 'DEPOSIT_REFUND', 'SERVICE_REFUND'];
const REFUNDS = ['DEPOSIT_REFUND', 'SERVICE_REFUND'];
const RETURN_STATUSES = ['succeeded', 'failed', 'cancelled', 'expired'];

/** A sanitised transport/protocol error; never contains provider bodies or credentials. */
export class GatewayError extends Error {
  /**
   * @param {string} code Stable local error code.
   * @param {number} [httpStatus] Gateway HTTP status, if received.
   */
  constructor(code, httpStatus) {
    super('Payment gateway request could not be completed');
    this.name = 'GatewayError';
    this.code = code;
    if (httpStatus !== undefined) this.httpStatus = httpStatus;
  }
}

/**
 * BR-17: derive and persist this key before calling the provider. A repeat
 * delivery uses the same key; refunds need a stored sequence for distinct parts.
 * This pure helper may run inside the PENDING-transaction database phase.
 * @param {string} bookingId Booking UUID.
 * @param {'DEPOSIT'|'BALANCE'|'DEPOSIT_REFUND'|'SERVICE_REFUND'} type Gateway transaction type.
 * @param {number} [sequence] Positive sequence for repeated/split refunds only.
 * @returns {string} `<bookingId>:<type>[:<sequence>]`.
 */
export function createIdempotencyKey(bookingId, type, sequence) {
  if (typeof bookingId !== 'string' || !UUID.test(bookingId) || !TYPES.includes(type)) {
    throw new TypeError('A booking UUID and gateway transaction type are required');
  }
  if (
    sequence !== undefined &&
    (!REFUNDS.includes(type) || !Number.isSafeInteger(sequence) || sequence < 1)
  ) {
    throw new TypeError('Only refunds may have a positive integer sequence');
  }
  return `${bookingId.toLowerCase()}:${type}${sequence === undefined ? '' : `:${sequence}`}`;
}

function amount(value) {
  if (!Number.isSafeInteger(value) || value <= 0 || value > 10_000_000) {
    throw new TypeError('Gateway amount must be positive whole pence within the provider limit');
  }
  return value;
}

function gatewayId(value) {
  if (typeof value !== 'string' || !GATEWAY_ID.test(value)) {
    throw new TypeError('Invalid gateway reference');
  }
  return value;
}

function reference(value) {
  if (value !== undefined && (typeof value !== 'string' || value.length > 100)) {
    throw new TypeError('Gateway reference must be at most 100 characters');
  }
  return value;
}

function signature(secret, text) {
  return createHmac('sha256', secret).update(text).digest('hex');
}

/**
 * Create the internal client from shared config. No network/config reads on import.
 * Responses/tokens are internal service data: encrypt tokens before persistence;
 * never log a response or pass it straight to a route/template.
 * No automatic retries. Timeout/network/protocol errors leave payment outcome
 * unknown; reconcile by lookupRequest(), never assume FAILED or resend a charge.
 * @param {object} options Shared config plus optional test dependencies.
 * @param {string|URL} options.gatewayUrl Configured provider origin, never request headers.
 * @param {string} options.gatewaySecret GATEWAY_SECRET; at least 32 characters.
 * @param {number} [options.timeoutMs=5000] Deadline covering headers AND response body.
 * @param {() => number} [options.now] Millisecond clock for signatures.
 * @param {typeof fetch} [options.fetchImpl] Injectable HTTP transport for tests.
 * @returns {object} Session, charge, refund, lookup, health and return-verification methods.
 */
export function createGatewayClient({
  gatewayUrl,
  gatewaySecret,
  timeoutMs = 5000,
  now = () => Date.now(),
  fetchImpl = fetch,
}) {
  let base;
  try {
    base = new URL(gatewayUrl);
  } catch {
    throw new TypeError('GATEWAY_URL must be an HTTP(S) origin');
  }
  if (
    !['http:', 'https:'].includes(base.protocol) ||
    base.username ||
    base.password ||
    base.pathname !== '/' ||
    base.search ||
    base.hash
  ) {
    throw new TypeError('GATEWAY_URL must be an HTTP(S) origin');
  }
  if (typeof gatewaySecret !== 'string' || gatewaySecret.length < 32) {
    throw new TypeError('GATEWAY_SECRET must be at least 32 characters');
  }
  if (
    !Number.isSafeInteger(timeoutMs) ||
    timeoutMs < 1 ||
    timeoutMs > 60_000 ||
    typeof fetchImpl !== 'function' ||
    typeof now !== 'function'
  ) {
    throw new TypeError('Invalid gateway client dependencies');
  }

  async function request(method, path, input, allowedStatuses, valid) {
    // BR-18: withTransaction() keeps this flag set through commit/rollback.
    if (isInTransaction()) throw new GatewayError('GATEWAY_IN_TRANSACTION');
    const raw = input === undefined ? '' : JSON.stringify(input);
    const timestamp = String(Math.floor(now() / 1000));
    const digest = createHash('sha256').update(raw).digest('hex');
    const signed = signature(gatewaySecret, `${timestamp}.${method}.${path}.${digest}`);
    const controller = new AbortController();
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      controller.abort();
    }, timeoutMs);
    try {
      const response = await fetchImpl(new URL(path, base), {
        method,
        redirect: 'manual', // Never forward signed requests to another origin.
        signal: controller.signal,
        headers: {
          'content-type': 'application/json',
          'x-gateway-timestamp': timestamp,
          'x-gateway-signature': signed,
        },
        body: input === undefined ? undefined : raw,
      });
      if (!allowedStatuses.includes(response.status)) {
        // Do not read or expose an error body: it could contain secrets.
        await response.body?.cancel();
        throw new GatewayError('GATEWAY_HTTP_ERROR', response.status);
      }
      let body;
      try {
        body = await response.json();
      } catch {
        throw new GatewayError(timedOut ? 'GATEWAY_TIMEOUT' : 'GATEWAY_PROTOCOL_ERROR');
      }
      if (
        !body ||
        typeof body !== 'object' ||
        Array.isArray(body) ||
        !valid(body, response.status)
      ) {
        throw new GatewayError('GATEWAY_PROTOCOL_ERROR');
      }
      return body;
    } catch (error) {
      if (error instanceof GatewayError) throw error;
      // Discard fetch errors/causes: they may include URLs, bodies or headers.
      throw new GatewayError(timedOut ? 'GATEWAY_TIMEOUT' : 'GATEWAY_NETWORK_ERROR');
    } finally {
      clearTimeout(timer);
    }
  }

  const isSession = (body) =>
    typeof body.id === 'string' &&
    GATEWAY_ID.test(body.id) &&
    ['OPEN', 'SUCCEEDED', 'FAILED', 'CANCELLED', 'EXPIRED'].includes(body.status) &&
    Number.isSafeInteger(body.amountPence) &&
    body.amountPence > 0 &&
    (body.status !== 'SUCCEEDED' ||
      (typeof body.token === 'string' && typeof body.chargeRef === 'string'));
  const isPayment = (body, status) =>
    status === 402
      ? body.status === 'FAILED' && ['card_declined', 'refund_failed'].includes(body.failureCode)
      : body.status === 'SUCCEEDED' &&
        Number.isSafeInteger(body.amountPence) &&
        body.amountPence > 0;

  return Object.freeze({
    /** @param {{bookingId: string, amountPence: number, returnUrl: string, reference?: string}} input */
    async createCheckoutSession({ bookingId, amountPence, returnUrl, reference: ref }) {
      let destination;
      try {
        destination = new URL(returnUrl);
      } catch {
        throw new TypeError('Invalid gateway return URL');
      }
      if (
        !['http:', 'https:'].includes(destination.protocol) ||
        destination.username ||
        destination.password
      ) {
        throw new TypeError('Invalid gateway return URL');
      }
      return request(
        'POST',
        '/v1/checkout-sessions',
        {
          idempotencyKey: createIdempotencyKey(bookingId, 'DEPOSIT'),
          amountPence: amount(amountPence),
          currency: 'GBP',
          returnUrl: destination.href,
          reference: reference(ref),
        },
        [201],
        (body) => isSession(body) && body.amountPence === amountPence && body.currency === 'GBP',
      );
    },
    /** @param {string} sessionId Provider checkout session ID; reads are signed. */
    async getCheckoutSession(sessionId) {
      return request(
        'GET',
        `/v1/checkout-sessions/${gatewayId(sessionId)}`,
        undefined,
        [200],
        isSession,
      );
    },
    /** @param {{bookingId: string, token: string, amountPence: number, reference?: string}} input */
    async charge({ bookingId, token, amountPence, reference: ref }) {
      return request(
        'POST',
        '/v1/charges',
        {
          idempotencyKey: createIdempotencyKey(bookingId, 'BALANCE'),
          token: gatewayId(token),
          amountPence: amount(amountPence),
          reference: reference(ref),
        },
        [201, 402],
        (body, status) =>
          isPayment(body, status) &&
          (status === 402 ||
            (typeof body.chargeRef === 'string' &&
              GATEWAY_ID.test(body.chargeRef) &&
              body.amountPence === amountPence)),
      );
    },
    /** @param {{bookingId: string, type: 'DEPOSIT_REFUND'|'SERVICE_REFUND', sequence?: number, chargeRef: string, amountPence: number}} input */
    async refund({ bookingId, type, sequence, chargeRef, amountPence }) {
      if (!REFUNDS.includes(type)) throw new TypeError('A refund transaction type is required');
      return request(
        'POST',
        '/v1/refunds',
        {
          idempotencyKey: createIdempotencyKey(bookingId, type, sequence),
          chargeRef: gatewayId(chargeRef),
          amountPence: amount(amountPence),
        },
        [201, 402],
        (body, status) =>
          isPayment(body, status) &&
          (status === 402 ||
            (typeof body.refundRef === 'string' &&
              GATEWAY_ID.test(body.refundRef) &&
              body.chargeRef === chargeRef &&
              body.amountPence === amountPence)),
      );
    },
    /**
     * Signed read only; null means the gateway has no stored request for the key.
     * @param {{bookingId: string, type: 'DEPOSIT'|'BALANCE'|'DEPOSIT_REFUND'|'SERVICE_REFUND', sequence?: number}} input
     */
    async lookupRequest({ bookingId, type, sequence }) {
      const key = createIdempotencyKey(bookingId, type, sequence);
      const operation =
        type === 'DEPOSIT' ? 'checkout_session' : type === 'BALANCE' ? 'charge' : 'refund';
      const body = await request(
        'GET',
        `/v1/requests/${encodeURIComponent(key)}`,
        undefined,
        [200, 404],
        (value, status) =>
          status === 404
            ? value.error === 'not_found'
            : value.idempotencyKey === key &&
              value.operation === operation &&
              Number.isInteger(value.httpStatus) &&
              value.httpStatus >= 200 &&
              value.httpStatus <= 599 &&
              value.result !== null &&
              typeof value.result === 'object' &&
              !Array.isArray(value.result),
      );
      return body.error === 'not_found' ? null : body;
    },
    /** @returns {Promise<{status: string}>} Reachability; signed even though the mock permits unsigned health. */
    async health() {
      return request('GET', '/health', undefined, [200], (body) => body.status === 'ok');
    },
    /**
     * Pure, constant-time return verification. A valid return only permits a
     * signed getCheckoutSession() lookup, never a booking/payment state change.
     * @param {{sessionId: string, status: string, timestamp: string, signature: string}} input
     * @returns {boolean}
     */
    verifyReturn({ sessionId, status, timestamp, signature: supplied }) {
      if (
        typeof sessionId !== 'string' ||
        !GATEWAY_ID.test(sessionId) ||
        !RETURN_STATUSES.includes(status) ||
        typeof timestamp !== 'string' ||
        !/^\d{1,12}$/.test(timestamp) ||
        typeof supplied !== 'string' ||
        !/^[0-9a-f]{64}$/.test(supplied) ||
        Math.abs(Math.floor(now() / 1000) - Number(timestamp)) > 300
      )
        return false;
      const expected = signature(gatewaySecret, `${timestamp}.RETURN.${sessionId}.${status}`);
      return timingSafeEqual(Buffer.from(supplied, 'hex'), Buffer.from(expected, 'hex'));
    },
  });
}
