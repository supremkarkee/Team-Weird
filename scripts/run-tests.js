// `npm test`: run the suite against the test database, never the development one.
//
// Locally (`docker compose run --rm app npm test`) the app container loads .env,
// where DATABASE_URL is the development database. This script points
// DATABASE_URL at TEST_DATABASE_URL, brings that database's migrations up to
// date, then runs `node --test` with the same environment CI uses. The test
// files that touch the database still check they are on garage_test.
//
// Arguments are passed on: `npm test -- tests/mail.test.js` runs one file.
import { spawnSync } from 'node:child_process';
import { createRequire } from 'node:module';
import path from 'node:path';

// HTTP integration tests talk directly to Express, not to the Compose TLS proxy.
const env = {
  ...process.env,
  NODE_ENV: 'test',
  APP_BASE_URL: 'http://app.localhost:3000',
  STAFF_BASE_URL: 'http://staff.localhost:3000',
};
delete env.TRUSTED_PROXY_IP;

if (env.TEST_DATABASE_URL) {
  env.DATABASE_URL = env.TEST_DATABASE_URL;
} else {
  console.warn(
    'TEST_DATABASE_URL is not set, so tests that need the database will refuse to run.\n' +
      'Add it to .env, pointing at the garage_test database (see docs/SETUP.md).',
  );
}

function run(args) {
  const result = spawnSync(process.execPath, args, { env, stdio: 'inherit' });
  if (result.error) throw result.error;
  return result.status ?? 1;
}

if (env.TEST_DATABASE_URL) {
  const require = createRequire(import.meta.url);
  const migrate = path.join(
    path.dirname(require.resolve('node-pg-migrate/package.json')),
    'bin',
    'node-pg-migrate.js',
  );
  const status = run([migrate, 'up']);
  if (status !== 0) {
    console.error('Could not bring the test database migrations up to date.');
    process.exit(status);
  }
}

process.exit(run(['--test', ...process.argv.slice(2)]));
