// T-73.4 (US-SA-03, AD-09, EC-52): set a new break-glass recovery code and print it once.
//
//   docker compose run --rm app npm run break-glass:new-code
//
// For the first code (the seed stores a random one nobody knows), or if the offline copy is
// lost. The old code stops working at once. The new code is printed to this terminal only:
// it is never logged or stored anywhere but as its Argon2id hash. Write it down, give it to
// the garage admin and tech admin to keep offline, then clear the terminal.
import { replaceRecoveryCode } from '../src/modules/identity/break-glass.js';
import { findSuperAdminId } from '../src/modules/identity/repository.js';
import { closePool } from '../src/shared/db.js';

try {
  const superAdminId = await findSuperAdminId();
  if (superAdminId === undefined) {
    console.error('There must be exactly one SUPER_ADMIN account. Nothing was changed.');
    process.exitCode = 1;
  } else {
    const recoveryCode = await replaceRecoveryCode(superAdminId);
    console.log('New break-glass recovery code (shown once, the old one no longer works):');
    console.log(recoveryCode);
  }
} finally {
  await closePool();
}
