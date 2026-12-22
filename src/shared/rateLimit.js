import { ipKeyGenerator, rateLimit } from 'express-rate-limit';

export const RATE_LIMITS = Object.freeze({
  signInPerAccount: Object.freeze({ windowMs: 60_000, limit: 5 }),
  signInPerIp: Object.freeze({ windowMs: 60_000, limit: 20 }),
  registrationPerIp: Object.freeze({ windowMs: 60 * 60_000, limit: 5 }),
  checkoutStartPerCustomer: Object.freeze({ windowMs: 60 * 60_000, limit: 10 }),
  failedPaymentPerCustomer: Object.freeze({ windowMs: 10 * 60_000, limit: 5 }),
  availabilityPerUser: Object.freeze({ windowMs: 60_000, limit: 60 }),
  // US-AUTH-08 AC3 (AD-10). Applied by T-35.2 on the reset route; T-37.2 leaves them.
  passwordResetPerIp: Object.freeze({ windowMs: 60 * 60_000, limit: 5 }),
  passwordResetPerEmail: Object.freeze({ windowMs: 60 * 60_000, limit: 3 }),
  // NFR-SEC-05 emailed-code requests (T-37.2, agreed with the team, EC-39)
  signInCodeResendPerAccount: Object.freeze({ windowMs: 10 * 60_000, limit: 3 }),
  signInCodeResendPerIp: Object.freeze({ windowMs: 60 * 60_000, limit: 20 }),
  // W-03 "Resend link" (T-37.2, agreed with the team, EC-39)
  verificationResendPerEmail: Object.freeze({ windowMs: 60 * 60_000, limit: 3 }),
  verificationResendPerIp: Object.freeze({ windowMs: 60 * 60_000, limit: 5 }),
});

function requestKey(req, fallback = req.ip) {
  return req.user?.id ?? fallback;
}

function accountKey(req) {
  const email = req.body?.email;
  return typeof email === 'string' && email.trim() !== ''
    ? `account:${email.trim().toLowerCase()}`
    : `ip:${ipKeyGenerator(req.ip)}`;
}

/**
 * The staff account waiting for its sign-in code (US-AUTH-03). The code form has no email,
 * so accountKey would fall back to the IP; the half-signed-in session names the account.
 */
function signInStepKey(req) {
  const userId = req.session?.signInStep?.userId;
  return typeof userId === 'string' ? `step:${userId}` : `ip:${ipKeyGenerator(req.ip)}`;
}

function logRateLimit(req, record) {
  void record({
    eventType: 'RATE_LIMITED',
    userId: req.user?.id,
    attemptedIdentifier: req.body?.email,
    portal: req.portal,
    ipAddress: req.ip,
    userAgent: req.get('user-agent'),
    requestId: req.id,
  }).catch((err) => console.error(err));
}

/** Create a limiter with the shared 429 response and security event hook. */
export function createRateLimiter({ windowMs, limit, keyGenerator, record }) {
  if (typeof record !== 'function') {
    throw new TypeError('rate limiter requires an injected security logger');
  }
  return rateLimit({
    windowMs,
    limit,
    keyGenerator,
    standardHeaders: 'draft-8',
    legacyHeaders: false,
    handler: (req, res) => {
      logRateLimit(req, record);
      res.status(429).type('text').send('Too many requests');
    },
  });
}

/** Build all AD-10 limiters with the shared security logger injected. */
export function createRateLimiters({ securityLog }) {
  if (!securityLog || typeof securityLog.record !== 'function') {
    throw new TypeError('rate limiters require an injected security logger');
  }
  const record = securityLog.record.bind(securityLog);
  return {
    signInPerAccount: createRateLimiter({
      ...RATE_LIMITS.signInPerAccount,
      keyGenerator: accountKey,
      record,
    }),
    signInPerIp: createRateLimiter({
      ...RATE_LIMITS.signInPerIp,
      keyGenerator: (req) => ipKeyGenerator(req.ip),
      record,
    }),
    registrationPerIp: createRateLimiter({
      ...RATE_LIMITS.registrationPerIp,
      keyGenerator: (req) => ipKeyGenerator(req.ip),
      record,
    }),
    checkoutStartPerCustomer: createRateLimiter({
      ...RATE_LIMITS.checkoutStartPerCustomer,
      keyGenerator: (req) => requestKey(req),
      record,
    }),
    failedPaymentPerCustomer: createRateLimiter({
      ...RATE_LIMITS.failedPaymentPerCustomer,
      keyGenerator: (req) => requestKey(req),
      record,
    }),
    availabilityPerUser: createRateLimiter({
      ...RATE_LIMITS.availabilityPerUser,
      keyGenerator: (req) => requestKey(req),
      record,
    }),
    passwordResetPerIp: createRateLimiter({
      ...RATE_LIMITS.passwordResetPerIp,
      keyGenerator: (req) => ipKeyGenerator(req.ip),
      record,
    }),
    // Keyed on the trimmed, lower-cased email, whether or not it has an account, so a
    // 429 reveals nothing
    passwordResetPerEmail: createRateLimiter({
      ...RATE_LIMITS.passwordResetPerEmail,
      keyGenerator: accountKey,
      record,
    }),
    signInCodeResendPerIp: createRateLimiter({
      ...RATE_LIMITS.signInCodeResendPerIp,
      keyGenerator: (req) => ipKeyGenerator(req.ip),
      record,
    }),
    signInCodeResendPerAccount: createRateLimiter({
      ...RATE_LIMITS.signInCodeResendPerAccount,
      keyGenerator: signInStepKey,
      record,
    }),
    verificationResendPerIp: createRateLimiter({
      ...RATE_LIMITS.verificationResendPerIp,
      keyGenerator: (req) => ipKeyGenerator(req.ip),
      record,
    }),
    // Keyed on the trimmed, lower-cased email, whether or not it has an account, so a
    // 429 reveals nothing
    verificationResendPerEmail: createRateLimiter({
      ...RATE_LIMITS.verificationResendPerEmail,
      keyGenerator: accountKey,
      record,
    }),
  };
}
