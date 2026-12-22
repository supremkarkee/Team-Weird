import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import { AUTH_FIXTURES } from '../src/shared/auth-fixtures.js';
import {
  assertSeedEnvironment,
  GARAGE_CONFIGURATION,
  SEED_CUSTOMERS,
  SEED_SERVICES,
  SEED_STAFF,
  SEED_VEHICLES,
  seedDatabase,
  seedSignInPassword,
} from '../seeds/seed.js';

function fakeDatabase({ failAt } = {}) {
  const queries = [];
  let transactionState = 'idle';
  return {
    queries,
    get transactionState() {
      return transactionState;
    },
    async withTransaction(callback) {
      transactionState = 'begun';
      try {
        const result = await callback({
          async query(text, values) {
            queries.push({ text, values });
            if (failAt && queries.length === failAt) throw new Error('synthetic database failure');
            return { rows: [], rowCount: 1 };
          },
        });
        transactionState = 'committed';
        return result;
      } catch (error) {
        transactionState = 'rolled back';
        throw error;
      }
    },
  };
}

const developmentEnvironment = {
  NODE_ENV: 'development',
  SEED_DATABASE: 'true',
  DATABASE_URL: 'postgres://user:password@localhost:5432/garage',
};

function runSeed(options = {}) {
  return seedDatabase({
    db: fakeDatabase(),
    passwordHasher: async () => 'argon2id:fixture',
    environment: developmentEnvironment,
    ...options,
  });
}

describe('seed safety', () => {
  test('requires explicit local development authorization and refuses production', () => {
    assert.throws(() =>
      assertSeedEnvironment({
        ...developmentEnvironment,
        SEED_DATABASE: 'false',
      }),
    );
    assert.throws(() =>
      assertSeedEnvironment({
        ...developmentEnvironment,
        NODE_ENV: 'production',
      }),
    );
    assert.throws(() =>
      assertSeedEnvironment({
        ...developmentEnvironment,
        DATABASE_URL: 'postgres://user:password@db.example/team_weird',
      }),
    );
    assert.throws(() =>
      assertSeedEnvironment({
        ...developmentEnvironment,
        DATABASE_URL: 'postgres://user:password@localhost:5432/other_local_db',
      }),
    );
    assert.equal(assertSeedEnvironment(developmentEnvironment), true);
  });

  test('seeds the agreed garage configuration and exactly four active bays', async () => {
    const db = fakeDatabase();
    await runSeed({
      db,
      passwordHasher: async (secret) => `argon2id:${secret}`,
      now: () => new Date('2026-01-01T00:00:00Z'),
    });
    const config = db.queries.find(({ text }) => text.includes('INSERT INTO garage_config'));
    assert.deepEqual(config.values.slice(0, 11), [
      GARAGE_CONFIGURATION.id,
      GARAGE_CONFIGURATION.timeZone,
      GARAGE_CONFIGURATION.operatingDays,
      GARAGE_CONFIGURATION.openingTime,
      GARAGE_CONFIGURATION.closingTime,
      GARAGE_CONFIGURATION.horizonDays,
      GARAGE_CONFIGURATION.depositPercent,
      GARAGE_CONFIGURATION.selfCancelMinutes,
      GARAGE_CONFIGURATION.maxActiveBookings,
      GARAGE_CONFIGURATION.maxCheckoutHolds,
      GARAGE_CONFIGURATION.noShowGraceMinutes,
    ]);
    const bays = db.queries.filter(({ text }) => text.includes('INSERT INTO bay'));
    assert.equal(bays.length, 4);
    assert.deepEqual(
      bays.map(({ values }) => values[0]),
      [1, 2, 3, 4],
    );
  });

  test('seeds 60, 120 and 180 minute active services', async () => {
    const db = fakeDatabase();
    await runSeed({ db });
    const services = db.queries.filter(({ text }) => text.includes('INSERT INTO service_type'));
    assert.deepEqual(
      services.map(({ values }) => values[3]),
      SEED_SERVICES.map((service) => service.durationMinutes),
    );
    assert.ok(services.every(({ text }) => text.includes('is_active')));
  });

  test('uses the shared authentication IDs and valid customer/staff roles', async () => {
    const db = fakeDatabase();
    await runSeed({ db });
    const users = db.queries.filter(({ text }) => text.includes('INSERT INTO app_user'));
    const identities = new Map(users.map(({ values }) => [values[0], values[3]]));
    for (const fixture of Object.values(AUTH_FIXTURES))
      assert.equal(identities.get(fixture.id), fixture.role);
    assert.ok(
      [...identities.values()].every((role) =>
        ['CUSTOMER', 'TECHNICIAN', 'GARAGE_ADMIN', 'TECH_ADMIN', 'SUPER_ADMIN'].includes(role),
      ),
    );
  });

  test('associates every vehicle with a fictional customer profile', async () => {
    const db = fakeDatabase();
    await runSeed({ db });
    const customerIds = new Set(
      db.queries
        .filter(({ text }) => text.includes('INSERT INTO customer_profile'))
        .map(({ values }) => values[0]),
    );
    const vehicles = db.queries.filter(({ text }) => text.includes('INSERT INTO vehicle'));
    assert.equal(vehicles.length, SEED_VEHICLES.length);
    assert.ok(vehicles.every(({ values }) => customerIds.has(values[1])));
  });

  test('uses conflict-safe inserts so repeated execution does not overwrite records', async () => {
    const db = fakeDatabase();
    await runSeed({ db });
    assert.ok(
      db.queries.every(({ text }) => text.includes('ON CONFLICT') && text.includes('DO NOTHING')),
    );
  });

  test('hashes runtime-generated secrets and keeps SQL parameterised', async () => {
    const db = fakeDatabase();
    const secrets = [];
    await runSeed({
      db,
      passwordHasher: async (secret) => {
        secrets.push(secret);
        return `argon2id:${secret}`;
      },
    });
    assert.equal(secrets.length, 7);
    assert.ok(secrets.every((secret) => secret.length >= 32));
    assert.ok(
      db.queries.every(({ text, values }) => {
        assert.ok(text.includes('$'));
        return secrets.every((secret) => !text.includes(secret) && !values.includes(secret));
      }),
    );
  });

  // T-38.2: seeded accounts sign in with SEED_USER_PASSWORD from .env (never committed).
  test('T-38.2: SEED_USER_PASSWORD becomes the password of every seeded account', async () => {
    const CHOSEN = 'Fixture-sign-in-2026';
    const hashed = [];
    const result = await runSeed({
      environment: { ...developmentEnvironment, SEED_USER_PASSWORD: CHOSEN },
      passwordHasher: async (value) => {
        hashed.push(value);
        return `argon2id:${hashed.length}`;
      },
    });
    const accounts = SEED_CUSTOMERS.length + SEED_STAFF.length;
    assert.equal(hashed.filter((value) => value === CHOSEN).length, accounts);
    // The super admin's recovery code stays random (break-glass is T-73.4).
    assert.equal(hashed.length, accounts + 1);
    assert.equal(result.signInReady, true);
  });

  test('T-38.2: without SEED_USER_PASSWORD the seeded passwords stay random', async () => {
    const result = await runSeed();
    assert.equal(result.signInReady, false);
    assert.equal(seedSignInPassword({}), undefined);
    assert.equal(seedSignInPassword({ SEED_USER_PASSWORD: '' }), undefined);
  });

  test('T-38.2: a SEED_USER_PASSWORD under 12 characters is refused', async () => {
    const SHORT = 'too-short';
    assert.throws(
      () => seedSignInPassword({ SEED_USER_PASSWORD: SHORT }),
      /at least 12 characters/,
    );
    await assert.rejects(
      runSeed({ environment: { ...developmentEnvironment, SEED_USER_PASSWORD: SHORT } }),
      /at least 12 characters/,
    );
  });

  test('rolls back the transaction when a write fails', async () => {
    const db = fakeDatabase({ failAt: 3 });
    await assert.rejects(runSeed({ db }), /synthetic database failure/);
    assert.equal(db.transactionState, 'rolled back');
  });
});
