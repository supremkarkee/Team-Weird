import { pathToFileURL } from 'node:url';
import { assertSeedEnvironment, seedDatabase } from './seed.js';

async function main() {
  assertSeedEnvironment();
  const db = await import('../src/shared/db.js');
  try {
    const { hash, argon2id } = await import('argon2');
    const result = await seedDatabase({
      db: { withTransaction: db.withTransaction },
      passwordHasher: (secret) => hash(secret, { type: argon2id }),
    });
    console.log(
      `Seeded ${result.users} users, ${result.services} services, ${result.bays} bays and ${result.vehicles} vehicles into ${new URL(process.env.DATABASE_URL).hostname}.`,
    );
    console.log(
      result.signInReady
        ? 'New seeded accounts use SEED_USER_PASSWORD. Accounts that already existed are unchanged.'
        : 'SEED_USER_PASSWORD is not set, so new seeded accounts cannot sign in.',
    );
  } finally {
    await db.closePool();
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch((error) => {
    console.error(error.message);
    process.exitCode = 1;
  });
}
