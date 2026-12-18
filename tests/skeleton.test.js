import test, { after, before } from 'node:test';
import assert from 'node:assert/strict';
import request from 'supertest';

// Synthetic local values, not real credentials. Keep the skeleton smoke tests independent of .env.
process.env.APP_BASE_URL ??= 'http://app.localhost:3000';
process.env.STAFF_BASE_URL ??= 'http://staff.localhost:3000';
process.env.DATABASE_URL ??= 'postgresql://localhost/garage_test';
process.env.SESSION_SECRET ??= 'test-only-not-a-real-secret';
const { createApp } = await import('../src/app.js');
const { query, closePool } = await import('../src/shared/db.js');
const { ensureGarageConfig } = await import('./helpers/garage-config.js');

// The customer home page (W-01) reads the garage settings (T-30.1).
before(() => ensureGarageConfig(query));
after(() => closePool());

const app = createApp();

test('Skeleton: customer portal responds', async () => {
  const response = await request(app).get('/').set('Host', 'app.localhost:3000');
  assert.equal(response.status, 200);
});

test('Skeleton: staff portal responds', async () => {
  const response = await request(app).get('/').set('Host', 'staff.localhost:3000');
  assert.equal(response.status, 200);
});

test('Skeleton: unknown host is rejected', async () => {
  const response = await request(app).get('/').set('Host', 'invalid.example');
  assert.equal(response.status, 400);
});
