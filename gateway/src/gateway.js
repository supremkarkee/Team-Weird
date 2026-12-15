// The mock payment gateway (ERD §5, "What the mock gateway must support").
// One plain Node HTTP server, no dependencies, state kept in memory.
// The contract for the app's client (T-21) is in gateway/README.md.
import http from 'node:http';
import { createHash, randomBytes } from 'node:crypto';
import { readCard } from './cards.js';
import { cardPage, messagePage, STYLESHEET } from './page.js';
import { signReturn, verifyRequest, TIMESTAMP_HEADER, SIGNATURE_HEADER } from './signing.js';

const MAX_BODY_BYTES = 10 * 1024;
const KEY_PATTERN = /^[\x21-\x7e]{1,255}$/; // printable ASCII, no spaces
const ID_PATTERN = /^[A-Za-z0-9_-]{8,64}$/;

const newId = (prefix) => `${prefix}_${randomBytes(18).toString('base64url')}`;
const fingerprintOf = (operation, input) =>
  createHash('sha256')
    .update(`${operation}:${JSON.stringify(input)}`)
    .digest('hex');

class HttpError extends Error {
  constructor(status, code) {
    super(code);
    this.status = status;
    this.code = code;
  }
}

/**
 * @param {object} options
 * @param {string} options.secret GATEWAY_SECRET, shared with the app
 * @param {string} options.publicUrl where browsers reach the gateway, e.g. http://pay.localhost:4000
 * @param {string[]} options.allowedReturnOrigins origins the browser may be sent back to
 * @param {() => number} [options.now] clock in ms (tests inject one)
 * @param {number} [options.slowMs] how late a SLOW card's first reply is
 * @param {number} [options.sessionTtlMs] how long a card page stays open (the hold, 330 s)
 * @param {(line: string) => void} [options.log] never given bodies, cards or tokens
 * @returns {import('node:http').Server}
 */
export function createGateway({
  secret,
  publicUrl,
  allowedReturnOrigins,
  now = () => Date.now(),
  slowMs = 15_000,
  sessionTtlMs = 330_000,
  log = () => {},
}) {
  if (typeof secret !== 'string' || secret.length < 32) {
    throw new Error('GATEWAY_SECRET must be at least 32 characters');
  }
  const returnOrigins = new Set(allowedReturnOrigins.map((o) => new URL(o).origin));
  const publicBase = new URL(publicUrl).origin;

  const sessions = new Map(); // id → checkout session
  const tokens = new Map(); // token → { brand, last4, behaviour }
  const charges = new Map(); // chargeRef → charge
  const requests = new Map(); // idempotency key → stored outcome

  const nowSeconds = () => Math.floor(now() / 1000);
  const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

  // ---- Checkout sessions ---------------------------------------------------

  function currentSession(id) {
    const s = sessions.get(id);
    if (s && s.status === 'OPEN' && now() >= s.expiresAt) s.status = 'EXPIRED';
    return s;
  }

  function sessionView(s) {
    const card = s.token ? tokens.get(s.token) : null;
    return {
      id: s.id,
      status: s.status,
      amountPence: s.amountPence,
      currency: s.currency,
      reference: s.reference,
      url: `${publicBase}/pay/${s.id}`,
      expiresAt: new Date(s.expiresAt).toISOString(),
      chargeRef: s.chargeRef,
      token: s.token,
      card: card ? { brand: card.brand, last4: card.last4 } : null,
      failureCode: s.failureCode,
    };
  }

  /** Requirement 2: the same key gives the same stored result; a different body is refused. */
  function idempotent(key, operation, input, run) {
    const fingerprint = fingerprintOf(operation, input);
    const prior = requests.get(key);
    if (prior) {
      if (prior.fingerprint !== fingerprint) throw new HttpError(409, 'idempotency_key_reused');
      return { status: prior.status, body: prior.body, replayed: true };
    }
    const result = run();
    requests.set(key, { operation, fingerprint, ...result });
    return result;
  }

  function requireKey(body) {
    if (typeof body.idempotencyKey !== 'string' || !KEY_PATTERN.test(body.idempotencyKey)) {
      throw new HttpError(400, 'invalid_idempotency_key');
    }
    return body.idempotencyKey;
  }

  function requireAmount(body) {
    const { amountPence } = body;
    if (!Number.isInteger(amountPence) || amountPence <= 0 || amountPence > 10_000_000) {
      throw new HttpError(400, 'invalid_amount');
    }
    return amountPence;
  }

  function optionalReference(body) {
    if (body.reference === undefined || body.reference === null) return null;
    if (typeof body.reference !== 'string' || body.reference.length > 100) {
      throw new HttpError(400, 'invalid_reference');
    }
    return body.reference;
  }

  function createSession(body) {
    const key = requireKey(body);
    const amountPence = requireAmount(body);
    const reference = optionalReference(body);
    if (body.currency !== undefined && body.currency !== 'GBP')
      throw new HttpError(400, 'invalid_currency');
    let returnUrl;
    try {
      returnUrl = new URL(body.returnUrl);
    } catch {
      throw new HttpError(400, 'invalid_return_url');
    }
    if (!returnOrigins.has(returnUrl.origin)) throw new HttpError(400, 'return_url_not_allowed');

    const input = { amountPence, currency: 'GBP', reference, returnUrl: returnUrl.href };
    return idempotent(key, 'checkout_session', input, () => {
      const s = {
        id: newId('cs'),
        amountPence,
        currency: 'GBP',
        reference,
        returnUrl: returnUrl.href,
        status: 'OPEN',
        expiresAt: now() + sessionTtlMs,
        chargeRef: null,
        token: null,
        failureCode: null,
      };
      sessions.set(s.id, s);
      return { status: 201, body: sessionView(s), sessionId: s.id };
    });
  }

  // ---- Charges and refunds (requirements 4 and 5) --------------------------

  function charge(body) {
    const key = requireKey(body);
    const amountPence = requireAmount(body);
    const reference = optionalReference(body);
    if (typeof body.token !== 'string') throw new HttpError(400, 'invalid_token');
    const input = { token: body.token, amountPence, reference };

    return idempotent(key, 'charge', input, () => {
      const card = tokens.get(body.token);
      if (!card) return { status: 404, body: { error: 'unknown_token' } };
      const slow = card.behaviour === 'SLOW';
      if (card.behaviour === 'LATER_CHARGES_FAIL') {
        return {
          status: 402,
          body: { status: 'FAILED', chargeRef: null, failureCode: 'card_declined' },
        };
      }
      const ref = newId('ch');
      charges.set(ref, { ref, amountPence, token: body.token, refundedPence: 0 });
      return { status: 201, body: { status: 'SUCCEEDED', chargeRef: ref, amountPence }, slow };
    });
  }

  function refund(body) {
    const key = requireKey(body);
    const amountPence = requireAmount(body);
    if (typeof body.chargeRef !== 'string') throw new HttpError(400, 'invalid_charge_ref');
    const input = { chargeRef: body.chargeRef, amountPence };

    return idempotent(key, 'refund', input, () => {
      const original = charges.get(body.chargeRef);
      if (!original) return { status: 404, body: { error: 'unknown_charge' } };
      const refundablePence = original.amountPence - original.refundedPence;
      if (amountPence > refundablePence) {
        return { status: 422, body: { error: 'exceeds_refundable', refundablePence } };
      }
      const card = tokens.get(original.token);
      const slow = card.behaviour === 'SLOW';
      const refundRef = newId('re');
      if (card.behaviour === 'REFUNDS_FAIL') {
        return {
          status: 402,
          body: {
            status: 'FAILED',
            refundRef,
            chargeRef: original.ref,
            failureCode: 'refund_failed',
          },
        };
      }
      original.refundedPence += amountPence;
      return {
        status: 201,
        body: { status: 'SUCCEEDED', refundRef, chargeRef: original.ref, amountPence },
        slow,
      };
    });
  }

  /** Requirement 3: the outcome of any earlier request, by its key. Always answers at once. */
  function lookup(key) {
    const prior = requests.get(key);
    if (!prior) throw new HttpError(404, 'not_found');
    const result =
      prior.operation === 'checkout_session'
        ? sessionView(currentSession(prior.sessionId))
        : prior.body;
    return {
      status: 200,
      body: { idempotencyKey: key, operation: prior.operation, httpStatus: prior.status, result },
    };
  }

  // ---- The card page (requirement 1) ---------------------------------------

  function returnTo(s, status) {
    const url = new URL(s.returnUrl);
    const timestamp = String(nowSeconds());
    url.searchParams.set('session', s.id);
    url.searchParams.set('status', status);
    url.searchParams.set('ts', timestamp);
    url.searchParams.set('sig', signReturn({ secret, timestamp, sessionId: s.id, status }));
    return url.href;
  }

  const STATUS_FOR_RETURN = {
    SUCCEEDED: 'succeeded',
    FAILED: 'failed',
    CANCELLED: 'cancelled',
    EXPIRED: 'expired',
  };

  /** Pays from the card form. Returns the redirect and whether its reply is late. */
  function pay(s, form) {
    if (s.status !== 'OPEN') return { redirect: returnTo(s, STATUS_FOR_RETURN[s.status]) };
    if (form.get('action') === 'cancel') {
      s.status = 'CANCELLED';
      return { redirect: returnTo(s, 'cancelled') };
    }
    const { errors, card } = readCard(
      { cardNumber: form.get('cardNumber'), expiry: form.get('expiry'), cvc: form.get('cvc') },
      new Date(now()),
    );
    if (errors) return { errors, values: { expiry: form.get('expiry') ?? '' } };

    if (card.behaviour === 'DECLINED') {
      s.status = 'FAILED';
      s.failureCode = 'card_declined';
      return { redirect: returnTo(s, 'failed') };
    }
    const token = newId('tok');
    tokens.set(token, card);
    const ref = newId('ch');
    charges.set(ref, { ref, amountPence: s.amountPence, token, refundedPence: 0 });
    Object.assign(s, { status: 'SUCCEEDED', token, chargeRef: ref });
    return { redirect: returnTo(s, 'succeeded'), slow: card.behaviour === 'SLOW' };
  }

  // ---- HTTP plumbing -------------------------------------------------------

  function readBody(req) {
    return new Promise((resolve, reject) => {
      const chunks = [];
      let size = 0;
      req.on('data', (chunk) => {
        size += chunk.length;
        if (size > MAX_BODY_BYTES) {
          reject(new HttpError(413, 'body_too_large'));
          req.destroy();
          return;
        }
        chunks.push(chunk);
      });
      req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
      req.on('error', reject);
    });
  }

  function sendJson(res, status, body, headers = {}) {
    res.writeHead(status, {
      'content-type': 'application/json; charset=utf-8',
      'cache-control': 'no-store',
      ...headers,
    });
    res.end(JSON.stringify(body));
  }

  const PAGE_HEADERS = {
    'content-type': 'text/html; charset=utf-8',
    'cache-control': 'no-store',
    'x-content-type-options': 'nosniff',
    'referrer-policy': 'no-referrer',
    'x-frame-options': 'DENY',
    'content-security-policy': [
      "default-src 'none'",
      "style-src 'self'",
      // Browsers check form-action on the redirect too, so the return origins are listed.
      `form-action 'self' ${[...returnOrigins].join(' ')}`,
      "frame-ancestors 'none'",
      "base-uri 'none'",
    ].join('; '),
  };

  const sendPage = (res, status, html) => {
    res.writeHead(status, PAGE_HEADERS);
    res.end(html);
  };

  async function handleApi(req, res, path, raw) {
    const ok = verifyRequest({
      secret,
      nowSeconds: nowSeconds(),
      method: req.method,
      path: req.url,
      body: raw,
      timestamp: req.headers[TIMESTAMP_HEADER],
      signature: req.headers[SIGNATURE_HEADER],
    });
    if (!ok) throw new HttpError(401, 'unauthorised');

    let result;
    const sessionMatch = /^\/v1\/checkout-sessions\/([^/]+)$/.exec(path);
    const requestMatch = /^\/v1\/requests\/([^/]+)$/.exec(path);

    if (req.method === 'GET' && sessionMatch) {
      const s = ID_PATTERN.test(sessionMatch[1]) ? currentSession(sessionMatch[1]) : undefined;
      if (!s) throw new HttpError(404, 'not_found');
      result = { status: 200, body: sessionView(s) };
    } else if (req.method === 'GET' && requestMatch) {
      result = lookup(decodeURIComponent(requestMatch[1]));
    } else if (
      req.method === 'POST' &&
      ['/v1/checkout-sessions', '/v1/charges', '/v1/refunds'].includes(path)
    ) {
      if (!String(req.headers['content-type'] ?? '').startsWith('application/json')) {
        throw new HttpError(415, 'json_required');
      }
      let body;
      try {
        body = JSON.parse(raw);
      } catch {
        throw new HttpError(400, 'invalid_json');
      }
      if (typeof body !== 'object' || body === null || Array.isArray(body))
        throw new HttpError(400, 'invalid_json');
      const run = {
        '/v1/checkout-sessions': createSession,
        '/v1/charges': charge,
        '/v1/refunds': refund,
      }[path];
      result = run(body);
    } else {
      throw new HttpError(404, 'not_found');
    }

    if (result.slow && !result.replayed) await wait(slowMs);
    sendJson(
      res,
      result.status,
      result.body,
      result.replayed ? { 'idempotent-replayed': 'true' } : {},
    );
  }

  async function handlePage(req, res, path, raw) {
    const match = /^\/pay\/([^/]+)$/.exec(path);
    const s = match && ID_PATTERN.test(match[1]) ? currentSession(match[1]) : undefined;
    if (!s)
      return sendPage(
        res,
        404,
        messagePage('Payment not found', 'This payment link is not valid.'),
      );

    if (req.method === 'GET') {
      if (s.status === 'EXPIRED') {
        return sendPage(
          res,
          410,
          messagePage('Payment expired', 'This payment link has expired. Go back and start again.'),
        );
      }
      if (s.status !== 'OPEN') {
        return sendPage(
          res,
          410,
          messagePage('Payment closed', 'This payment has already been completed or cancelled.'),
        );
      }
      return sendPage(res, 200, cardPage({ session: s }));
    }

    if (
      !String(req.headers['content-type'] ?? '').startsWith('application/x-www-form-urlencoded')
    ) {
      throw new HttpError(415, 'form_required');
    }
    const outcome = pay(s, new URLSearchParams(raw));
    if (outcome.errors) {
      return sendPage(
        res,
        400,
        cardPage({ session: s, errors: outcome.errors, values: outcome.values }),
      );
    }
    if (outcome.slow) await wait(slowMs);
    res.writeHead(303, {
      location: outcome.redirect,
      'cache-control': 'no-store',
      'referrer-policy': 'no-referrer',
    });
    return res.end();
  }

  const server = http.createServer(async (req, res) => {
    const path = new URL(req.url, 'http://gateway').pathname;
    try {
      if (req.method === 'GET' && path === '/health') return sendJson(res, 200, { status: 'ok' });
      if (req.method === 'GET' && path === '/static/pay.css') {
        res.writeHead(200, {
          'content-type': 'text/css; charset=utf-8',
          'x-content-type-options': 'nosniff',
        });
        return res.end(STYLESHEET);
      }
      const raw = req.method === 'POST' ? await readBody(req) : '';
      if (path.startsWith('/v1/')) await handleApi(req, res, path, raw);
      else if (path.startsWith('/pay/') && (req.method === 'GET' || req.method === 'POST')) {
        await handlePage(req, res, path, raw);
      } else throw new HttpError(404, 'not_found');
    } catch (err) {
      const status = err instanceof HttpError ? err.status : 500;
      const code = err instanceof HttpError ? err.code : 'internal_error';
      if (status === 500) log(`gateway error on ${req.method} ${path}: ${err.message}`);
      if (!res.headersSent) sendJson(res, status, { error: code });
    } finally {
      log(`${req.method} ${path.replace(/\/(cs|ch|re|tok)_[^/]+/, '/$1_…')} ${res.statusCode}`);
    }
  });
  return server;
}
