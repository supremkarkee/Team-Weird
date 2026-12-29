// T-74.4 / NFR-SEC-09: exercise the same Caddyfile and image as the local Compose stack.
// CI runs this against a disposable proxy. Local Docker-host runs can opt in explicitly.
// The HTTP redirect never needs an app/gateway backend or the local CA to be trusted.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { readFileSync } from 'node:fs';
import { setTimeout as delay } from 'node:timers/promises';
import request from 'supertest';
import { test } from 'node:test';

const enabled = process.env.CI === 'true' || process.env.RUN_CADDY_REDIRECT_TEST === '1';
const compose = fileURLToPath(new URL('../docker-compose.yml', import.meta.url));
const caddyfile = fileURLToPath(new URL('../docker/caddy/Caddyfile', import.meta.url));

const docker = (args) =>
  execFileSync('docker', args, { encoding: 'utf8', timeout: 120_000 }).trim();

test('NFR-SEC-09: Caddy redirects HTTP to HTTPS on both portals and the mock gateway', {
  skip: !enabled && 'Run on a Docker host with RUN_CADDY_REDIRECT_TEST=1',
  timeout: 180_000,
}, async (t) => {
  // Keep this check on the same image version as Compose rather than a second pinned value.
  const image = readFileSync(compose, 'utf8').match(/^\s+image:\s+(caddy:[^\s]+)\s*$/m)?.[1];
  assert.ok(image, 'Caddy image is pinned in docker-compose.yml');
  const container = docker([
    'run', '--detach', '--publish', '127.0.0.1::80',
    '--volume', `${caddyfile}:/etc/caddy/Caddyfile:ro`,
    '--tmpfs', '/data', '--tmpfs', '/config',
    image,
  ]);
  t.after(() => docker(['rm', '--force', container]));

  const binding = docker(['port', container, '80/tcp']);
  const port = binding.match(/^127\.0\.0\.1:(\d+)$/)?.[1];
  assert.ok(port, 'proxy uses a disposable loopback-only port');
  const proxy = request(`http://127.0.0.1:${port}`);

  // Caddy generates its internal certificates on startup, so wait for its HTTP listener.
  for (let attempt = 0; ; attempt += 1) {
    try {
      await proxy.get('/').set('Host', 'app.localhost').timeout(1_000);
      break;
    } catch (error) {
      if (attempt === 29) throw error;
      await delay(500);
    }
  }

  for (const host of ['app.localhost', 'staff.localhost', 'pay.localhost']) {
    for (const method of ['get', 'post']) {
      const path = '/login?next=%2F';
      await proxy[method](path)
        .set('Host', host)
        .expect(308)
        .expect('Location', `https://${host}${path}`);
    }
  }
});
