// T-97.4 / NFR-SEC-04 and NFR-SEC-09: validate the resolved Compose model.
// The app trusts exactly Caddy's TLS-network IP; every TLS peer is pinned so
// Docker cannot allocate a reserved address to another container on startup.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { copyFileSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { BlockList, isIPv4 } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { test } from 'node:test';

const enabled = process.env.CI === 'true' || process.env.RUN_CADDY_REDIRECT_TEST === '1';
const composeFile = fileURLToPath(new URL('../docker-compose.yml', import.meta.url));

test(
  'T-97.4: Compose pins a single trusted proxy path and publishes only loopback ports',
  { skip: !enabled && 'Run on a Docker host with RUN_CADDY_REDIRECT_TEST=1' },
  (t) => {
    // Render a copy with synthetic values: the test never reads the developer's
    // .env or starts real services. Docker Compose validates the model itself.
    const dir = mkdtempSync(join(tmpdir(), 'team-weird-compose-tls-'));
    t.after(() => rmSync(dir, { recursive: true, force: true }));
    const modelPath = join(dir, 'compose.yml');
    const fixture = join(dir, '.env');
    copyFileSync(composeFile, modelPath);
    const fixtureEnv = {
      POSTGRES_USER: 'compose_test',
      POSTGRES_PASSWORD: 'compose-test-only',
      POSTGRES_DB: 'garage_test',
    };
    writeFileSync(
      fixture,
      Object.entries(fixtureEnv)
        .map(([key, value]) => `${key}=${value}\n`)
        .join(''),
    );
    const model = JSON.parse(
      execFileSync(
        'docker',
        [
          'compose',
          '--project-directory', dir,
          '--env-file', fixture,
          '-f', modelPath,
          'config', '--format', 'json',
        ],
        {
          cwd: dir,
          env: { ...process.env, ...fixtureEnv, COMPOSE_PROJECT_NAME: 'team-weird-tls-check' },
          encoding: 'utf8',
          timeout: 30_000,
        },
      ),
    );

    const { app, caddy, gateway, db, mail } = model.services;
    assert.deepEqual(Object.keys(caddy.networks), ['tls'], 'Caddy has only one path to app');
    assert.deepEqual(Object.keys(gateway.networks), ['tls'], 'gateway uses the TLS bridge');
    assert.deepEqual(Object.keys(app.networks).sort(), ['default', 'tls']);
    assert.deepEqual(Object.keys(db.networks), ['default']);
    assert.deepEqual(Object.keys(mail.networks), ['default']);

    const ips = [app, caddy, gateway].map((service) => service.networks.tls.ipv4_address);
    assert.ok(ips.every((ip) => typeof ip === 'string' && isIPv4(ip)), 'all TLS peers are pinned');
    assert.equal(new Set(ips).size, ips.length, 'TLS peer addresses are unique');
    const [subnet, prefix] = model.networks.tls.ipam.config[0].subnet.split('/');
    const bridge = new BlockList();
    bridge.addSubnet(subnet, Number(prefix), 'ipv4');
    assert.ok(
      ips.every((ip) => bridge.check(ip, 'ipv4')),
      'all peer addresses are on the TLS bridge',
    );
    assert.equal(app.environment.TRUSTED_PROXY_IP, caddy.networks.tls.ipv4_address);

    for (const service of [app, gateway]) {
      assert.equal(service.environment.APP_BASE_URL, 'https://app.localhost');
      assert.equal(service.environment.STAFF_BASE_URL, 'https://staff.localhost');
      assert.equal(service.environment.GATEWAY_PUBLIC_URL, 'https://pay.localhost');
    }
    assert.equal(app.environment.GATEWAY_URL, 'http://gateway:4000');

    const published = Object.entries(model.services).flatMap(([name, service]) =>
      (service.ports ?? []).map((port) => {
        assert.equal(port.host_ip, '127.0.0.1', `${name} must bind only to loopback`);
        return `${name}:${port.published}:${port.target}`;
      }),
    );
    assert.deepEqual(
      published.sort(),
      ['caddy:80:80', 'caddy:443:443', 'db:5432:5432', 'mail:8025:8025'].sort(),
    );
  },
);
