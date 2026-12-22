import assert from 'node:assert/strict';
import express from 'express';
import { test } from 'node:test';
import request from 'supertest';

process.env.APP_BASE_URL ??= 'http://app.localhost';
process.env.STAFF_BASE_URL ??= 'http://staff.localhost';
process.env.DATABASE_URL ??= 'postgres://localhost:5432/test';
process.env.SESSION_SECRET ??= 'test-only-session-value';

const { createRateLimiter, createRateLimiters, RATE_LIMITS } =
  await import('../src/shared/rateLimit.js');
const { createSecurityLog, hashAttemptedIdentifier } = await import('../src/shared/securityLog.js');

function fakeSecurityLog(events = []) {
  return {
    events,
    record: async (event) => events.push(event),
  };
}

function createLimitApp(limiter, { userId } = {}) {
  const app = express();
  app.use(express.urlencoded({ extended: false }));
  app.use((req, _res, next) => {
    req.portal = 'APP';
    const headerUser = req.get('x-user');
    if (userId || headerUser) req.user = { id: headerUser ?? userId, role: 'CUSTOMER' };
    next();
  });
  if (Array.isArray(limiter)) limiter.forEach((middleware) => app.use(middleware));
  else app.use(limiter);
  app.all('/', (_req, res) => res.send('ok'));
  return app;
}

async function expectAllowed(app, count, body = {}) {
  for (let index = 0; index < count; index += 1) {
    await request(app).post('/').type('form').send(body).expect(200);
  }
}

test('sign-in allows five requests per account per minute, then returns 429', async () => {
  const securityLog = fakeSecurityLog();
  const { signInPerAccount } = createRateLimiters({ securityLog });
  const app = createLimitApp(signInPerAccount);

  await expectAllowed(app, RATE_LIMITS.signInPerAccount.limit, {
    email: 'a@example.test',
  });
  await request(app).post('/').type('form').send({ email: 'a@example.test' }).expect(429);
  assert.equal(securityLog.events.at(-1).eventType, 'RATE_LIMITED');
});

test('sign-in allows twenty requests per IP per minute', async () => {
  const { signInPerIp } = createRateLimiters({
    securityLog: fakeSecurityLog(),
  });
  const app = createLimitApp(signInPerIp);

  await expectAllowed(app, RATE_LIMITS.signInPerIp.limit);
  await request(app).post('/').expect(429);
});

test('account and IP counters are independent', async () => {
  const securityLog = fakeSecurityLog();
  const { signInPerAccount, signInPerIp } = createRateLimiters({ securityLog });
  const app = createLimitApp([signInPerAccount, signInPerIp]);

  await expectAllowed(app, 5, { email: 'a@example.test' });
  await expectAllowed(app, 5, { email: 'b@example.test' });
  for (let index = 0; index < 10; index += 1) {
    await request(app)
      .post('/')
      .type('form')
      .send({ email: `new-${index}@example.test` })
      .expect(200);
  }
  await request(app).post('/').type('form').send({ email: 'another@example.test' }).expect(429);
});

test('registration allows five requests per hour per IP', async () => {
  const { registrationPerIp } = createRateLimiters({
    securityLog: fakeSecurityLog(),
  });
  const app = createLimitApp(registrationPerIp);

  await expectAllowed(app, RATE_LIMITS.registrationPerIp.limit);
  await request(app).post('/').expect(429);
});

test('checkout start allows ten requests per hour per customer', async () => {
  const { checkoutStartPerCustomer } = createRateLimiters({
    securityLog: fakeSecurityLog(),
  });
  const app = createLimitApp(checkoutStartPerCustomer, {
    userId: 'customer-a',
  });

  await expectAllowed(app, RATE_LIMITS.checkoutStartPerCustomer.limit);
  await request(app).post('/').expect(429);
});

test('failed payments allow five requests per ten minutes per customer', async () => {
  const { failedPaymentPerCustomer } = createRateLimiters({
    securityLog: fakeSecurityLog(),
  });
  const app = createLimitApp(failedPaymentPerCustomer, {
    userId: 'customer-a',
  });

  await expectAllowed(app, RATE_LIMITS.failedPaymentPerCustomer.limit);
  await request(app).post('/').expect(429);
});

test('availability allows sixty requests per minute per user', async () => {
  const { availabilityPerUser } = createRateLimiters({
    securityLog: fakeSecurityLog(),
  });
  const app = createLimitApp(availabilityPerUser, { userId: 'customer-a' });

  await expectAllowed(app, RATE_LIMITS.availabilityPerUser.limit);
  await request(app).post('/').expect(429);
});

test('authenticated users have separate customer counters', async () => {
  const { checkoutStartPerCustomer } = createRateLimiters({
    securityLog: fakeSecurityLog(),
  });
  const app = createLimitApp(checkoutStartPerCustomer, {
    userId: 'customer-a',
  });

  await expectAllowed(app, 10, {});
  await request(app).post('/').set('x-user', 'customer-b').expect(200);
  await request(app).post('/').set('x-user', 'customer-a').expect(429);
});

test('a limiter resets after its configured window', async () => {
  const limiter = createRateLimiter({
    windowMs: 25,
    limit: 1,
    keyGenerator: () => 'reset-client',
    record: async () => {},
  });
  const app = createLimitApp(limiter);

  await request(app).post('/').expect(200);
  await request(app).post('/').expect(429);
  await new Promise((resolve) => setTimeout(resolve, 40));
  await request(app).post('/').expect(200);
});

test('security log uses parameterised SQL and hashes unknown identifiers', async () => {
  const calls = [];
  const securityLog = createSecurityLog({
    db: { query: async (...args) => calls.push(args) },
  });
  await securityLog.record({
    eventType: 'LOGIN_FAILED',
    attemptedIdentifier: ' Person@Example.COM ',
    portal: 'APP',
    ipAddress: '127.0.0.1',
    userAgent: 'test-agent',
    requestId: '00000000-0000-4000-8000-000000000099',
  });

  assert.equal(calls.length, 1);
  assert.match(calls[0][0], /VALUES \(\$1, \$2, \$3, \$4, \$5, \$6, \$7\)/);
  assert.equal(calls[0][1][2], hashAttemptedIdentifier('person@example.com'));
  assert.notEqual(calls[0][1][2], 'Person@Example.COM');
});

test('security log rejects invalid event types and excludes secrets', async () => {
  const calls = [];
  const securityLog = createSecurityLog({
    db: { query: async (...args) => calls.push(args) },
  });
  await assert.rejects(
    securityLog.record({ eventType: 'NOT_A_SECURITY_EVENT' }),
    /Unknown security event type/,
  );
  await securityLog.record({
    eventType: 'LOGIN_FAILED',
    attemptedIdentifier: 'unknown@example.test',
    password: 'password-do-not-store',
    token: 'token-do-not-store',
    recoveryCode: 'recovery-do-not-store',
    portal: 'APP',
  });
  assert.equal(calls.length, 1);
  assert.equal(calls[0][1].includes('password-do-not-store'), false);
  assert.equal(calls[0][1].includes('token-do-not-store'), false);
  assert.equal(calls[0][1].includes('recovery-do-not-store'), false);
});

test('security logging database failures do not replace a 429 response', async () => {
  const dbError = new Error('database unavailable');
  const securityLog = createSecurityLog({
    db: { query: async () => Promise.reject(dbError) },
  });
  await assert.rejects(
    securityLog.record({ eventType: 'RATE_LIMITED', portal: 'APP' }),
    (error) => error === dbError,
  );

  const originalError = console.error;
  console.error = () => {};
  try {
    const limiter = createRateLimiter({
      windowMs: 60_000,
      limit: 1,
      keyGenerator: () => 'db-failure-client',
      record: securityLog.record,
    });
    const app = createLimitApp(limiter);
    await request(app).post('/').expect(200);
    await request(app).post('/').expect(429);
  } finally {
    console.error = originalError;
  }
});

test('T-10 Done when: a valid event is written, an unknown type and a bad portal are refused', async () => {
  const calls = [];
  const securityLog = createSecurityLog({
    db: { query: async (...args) => calls.push(args) },
  });

  // A valid event is written with its values in the ERD §7 column order
  await securityLog.record({
    eventType: 'ACCESS_DENIED',
    userId: '00000000-0000-4000-8000-000000000001',
    portal: 'APP',
  });
  assert.equal(calls.length, 1);
  assert.deepEqual(calls[0][1].slice(0, 4), [
    'ACCESS_DENIED',
    '00000000-0000-4000-8000-000000000001',
    null,
    'APP',
  ]);

  // Unknown type, unknown portal and missing portal are all refused before any SQL runs
  await assert.rejects(
    securityLog.record({ eventType: 'NOT_A_SECURITY_EVENT', portal: 'APP' }),
    /Unknown security event type/,
  );
  await assert.rejects(
    securityLog.record({ eventType: 'LOGIN_FAILED', portal: 'ADMIN' }),
    /Unknown security event portal/,
  );
  await assert.rejects(
    securityLog.record({ eventType: 'LOGIN_FAILED' }),
    /Unknown security event portal/,
  );
  assert.equal(calls.length, 1);
});

// T-37.2: the limits agreed for emailed-code and verification resends (EC-39)
test('EC-39: the new resend limits have the agreed values', () => {
  assert.deepEqual(RATE_LIMITS.signInCodeResendPerAccount, { windowMs: 10 * 60_000, limit: 3 });
  assert.deepEqual(RATE_LIMITS.signInCodeResendPerIp, { windowMs: 60 * 60_000, limit: 20 });
  assert.deepEqual(RATE_LIMITS.verificationResendPerEmail, { windowMs: 60 * 60_000, limit: 3 });
  assert.deepEqual(RATE_LIMITS.verificationResendPerIp, { windowMs: 60 * 60_000, limit: 5 });
});

/** A tiny app whose session says which staff account is waiting for its code. */
function createCodeStepApp(limiters) {
  const app = express();
  app.use((req, _res, next) => {
    req.portal = 'STAFF';
    const waiting = req.get('x-waiting');
    req.session = waiting ? { signInStep: { userId: waiting } } : {};
    next();
  });
  limiters.forEach((middleware) => app.use(middleware));
  app.all('/', (_req, res) => res.send('ok'));
  return app;
}

test('EC-39: code resends are counted per waiting account, not per IP', async () => {
  const { signInCodeResendPerAccount } = createRateLimiters({ securityLog: fakeSecurityLog() });
  const app = createCodeStepApp([signInCodeResendPerAccount]);

  for (let index = 0; index < 3; index += 1) {
    await request(app).post('/').set('x-waiting', 'account-a').expect(200);
  }
  await request(app).post('/').set('x-waiting', 'account-a').expect(429);
  // The same IP, but another account waiting for its code, has its own count
  await request(app).post('/').set('x-waiting', 'account-b').expect(200);
});

test('EC-39: code resends allow twenty per IP per hour across accounts', async () => {
  const { signInCodeResendPerIp } = createRateLimiters({ securityLog: fakeSecurityLog() });
  const app = createCodeStepApp([signInCodeResendPerIp]);

  for (let index = 0; index < 20; index += 1) {
    await request(app).post('/').set('x-waiting', `account-${index}`).expect(200);
  }
  await request(app).post('/').set('x-waiting', 'account-new').expect(429);
});

test('EC-39: verification resends count the trimmed, lower-cased email', async () => {
  const { verificationResendPerEmail } = createRateLimiters({ securityLog: fakeSecurityLog() });
  const app = createLimitApp(verificationResendPerEmail);

  await expectAllowed(app, 3, { email: 'a@example.test' });
  await request(app).post('/').type('form').send({ email: '  A@Example.TEST ' }).expect(429);
  await request(app).post('/').type('form').send({ email: 'b@example.test' }).expect(200);
});

test('EC-39: verification resends allow five per IP per hour', async () => {
  const { verificationResendPerIp } = createRateLimiters({ securityLog: fakeSecurityLog() });
  const app = createLimitApp(verificationResendPerIp);

  await expectAllowed(app, 5);
  await request(app).post('/').expect(429);
});
