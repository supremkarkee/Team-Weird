import { pathToFileURL } from 'node:url';
import { assertSeedEnvironment, seedDatabase } from './seed.js';

async function main() {
  assertSeedEnvironment();
  const [{ withTransaction }, { hash, argon2id }] = await Promise.all([
    import('../src/shared/db.js'),
    import('argon2'),
  ]);
  const result = await seedDatabase({
    db: { withTransaction },
    passwordHasher: (secret) => hash(secret, { type: argon2id }),
  });
  console.log(
    `Seeded ${result.users} users, ${result.services} services, ${result.bays} bays and ${result.vehicles} vehicles into ${new URL(process.env.DATABASE_URL).hostname}.`,
  );
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch((error) => {
    console.error(error.message);
    process.exitCode = 1;
  });
}
