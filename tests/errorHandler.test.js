import { test, before, after, mock } from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import express from 'express';
import nunjucks from 'nunjucks';
import request from 'supertest';
import { createErrorHandler, notFound } from '../src/shared/errorHandler.js';
import { ForbiddenError, ConflictError, ValidationError } from '../src/shared/errors.js';

const views = path.join(path.dirname(fileURLToPath(import.meta.url)), '../src/views');

function makeApp(securityLog) {
  const app = express();
  nunjucks.configure(views, { autoescape: true, express: app });
  app.use((req, res, next) => {
    req.id = 'req-1';
    req.portal = 'APP';
    req.user = { id: 'user-1' };
    next();
  });
  app.get('/403', () => {
    throw new ForbiddenError('not_owner');
  });
  app.get('/400', () => {
    throw new ValidationError({ name: 'x' });
  });
  app.get('/409', () => {
    throw new ConflictError();
  });
  app.get('/boom', () => {
    throw new Error('secret detail');
  });
  app.get('/status/:s', (req) => {
    const err = new Error('odd');
    err.status = req.params.s === 'x' ? 'x' : Number(req.params.s);
    throw err;
  });
  app.use(notFound);
  app.use(createErrorHandler({ securityLog }));
  return app;
}

function fakeLog() {
  const calls = [];
  return {
    calls,
    record: async (e) => {
      calls.push(e);
    },
  };
}

// Keep the test output clean: the handler logs 5xx errors on purpose.
before(() => mock.method(console, 'error', () => {}));
after(() => mock.restoreAll());

test('403 renders W-47 and logs one ACCESS_DENIED event', async () => {
  const log = fakeLog();
  const res = await request(makeApp(log)).get('/403').set('User-Agent', 'ua');
  assert.equal(res.status, 403);
  assert.match(res.text, /Access denied/);
  assert.doesNotMatch(res.text, /not_owner/);
  assert.equal(log.calls.length, 1);
  const { ipAddress, ...rest } = log.calls[0];
  assert.equal(typeof ipAddress, 'string');
  assert.deepEqual(rest, {
    eventType: 'ACCESS_DENIED',
    userId: 'user-1',
    attemptedIdentifierHash: null,
    portal: 'APP',
    userAgent: 'ua',
    requestId: 'req-1',
  });
});

test('a failing security log still returns 403', async () => {
  const log = {
    record: async () => {
      throw new Error('db down');
    },
  };
  const res = await request(makeApp(log)).get('/403');
  assert.equal(res.status, 403);
  assert.match(res.text, /Access denied/);
});

test('404, 400 and 409 keep their status; only 403 is logged', async () => {
  const log = fakeLog();
  const app = makeApp(log);
  const r404 = await request(app).get('/nope');
  assert.equal(r404.status, 404);
  assert.match(r404.text, /Page not found/);
  for (const [url, status] of [
    ['/400', 400],
    ['/409', 409],
  ]) {
    const res = await request(app).get(url);
    assert.equal(res.status, status);
    assert.match(res.text, /Something went wrong/); // W-48
  }
  assert.equal(log.calls.length, 0);
});

test('5xx shows W-48 with no detail or stack trace', async () => {
  const res = await request(makeApp(fakeLog())).get('/boom');
  assert.equal(res.status, 500);
  assert.match(res.text, /Something went wrong/);
  assert.doesNotMatch(res.text, /secret detail|at .*\.js:\d+/);
});

test('statuses outside 400-599 become 500', async () => {
  const app = makeApp(fakeLog());
  for (const s of ['200', '302', '999', 'x']) {
    const res = await request(app).get(`/status/${s}`);
    assert.equal(res.status, 500, s);
  }
});

test('headersSent hands the error on to Express', async () => {
  const handler = createErrorHandler({ securityLog: fakeLog() });
  const err = new Error('late');
  const next = mock.fn();
  await handler(err, {}, { headersSent: true }, next);
  assert.equal(next.mock.callCount(), 1);
  assert.equal(next.mock.calls[0].arguments[0], err);
});
