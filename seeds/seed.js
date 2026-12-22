import { randomBytes } from 'node:crypto';
import { AUTH_FIXTURES } from '../src/shared/auth-fixtures.js';

const LOCAL_DATABASE_HOSTS = new Set(['localhost', '127.0.0.1', '::1', 'db']);
const ALLOWED_ENVIRONMENTS = new Set(['development', 'test']);
const APPROVED_DATABASE_NAMES = Object.freeze({
  development: 'garage',
  test: 'garage_test',
});

export const SEED_CUSTOMERS = Object.freeze([
  Object.freeze({
    ...AUTH_FIXTURES.CUSTOMER,
    email: 'customer@example.test',
    fullName: 'Fictional Customer',
    phoneNumber: '+441234567890',
  }),
  Object.freeze({
    id: '00000000-0000-4000-8000-000000000006',
    role: 'CUSTOMER',
    label: 'Second customer (seed only)',
    email: 'customer.two@example.test',
    fullName: 'Second Fictional Customer',
    phoneNumber: '+441234567891',
  }),
]);

export const SEED_STAFF = Object.freeze([
  Object.freeze({
    ...AUTH_FIXTURES.TECHNICIAN,
    email: 'technician@example.test',
    fullName: 'Fictional Technician',
  }),
  Object.freeze({
    ...AUTH_FIXTURES.GARAGE_ADMIN,
    email: 'garage.admin@example.test',
    fullName: 'Fictional Garage Admin',
  }),
  Object.freeze({
    ...AUTH_FIXTURES.TECH_ADMIN,
    email: 'tech.admin@example.test',
    fullName: 'Fictional Tech Admin',
  }),
  Object.freeze({
    ...AUTH_FIXTURES.SUPER_ADMIN,
    email: 'super.admin@example.test',
    fullName: 'Fictional Super Admin',
  }),
]);

// Names and prices are proposed development fixture values; only durations are
// specified by the ERD. Prices are positive integer pence as required by it.
export const SEED_SERVICES = Object.freeze([
  Object.freeze({
    id: '10000000-0000-4000-8000-000000000001',
    name: 'Basic Service',
    description: 'Proposed fixture service',
    durationMinutes: 60,
    pricePence: 6000,
  }),
  Object.freeze({
    id: '10000000-0000-4000-8000-000000000002',
    name: 'Comprehensive Service',
    description: 'Proposed fixture service',
    durationMinutes: 120,
    pricePence: 12000,
  }),
  Object.freeze({
    id: '10000000-0000-4000-8000-000000000003',
    name: 'Full Service',
    description: 'Proposed fixture service',
    durationMinutes: 180,
    pricePence: 18000,
  }),
]);

export const SEED_VEHICLES = Object.freeze([
  Object.freeze({
    id: '20000000-0000-4000-8000-000000000001',
    ownerId: SEED_CUSTOMERS[0].id,
    registrationNumber: 'TEST001',
    make: 'Fictional Motors',
    model: 'Model One',
    manufactureYear: 2020,
    fuelType: 'PETROL',
    transmission: 'MANUAL',
  }),
  Object.freeze({
    id: '20000000-0000-4000-8000-000000000002',
    ownerId: SEED_CUSTOMERS[0].id,
    registrationNumber: 'TEST002',
    make: 'Fictional Motors',
    model: 'Model Two',
    manufactureYear: 2021,
    fuelType: 'ELECTRIC',
    transmission: 'AUTOMATIC',
  }),
  Object.freeze({
    id: '20000000-0000-4000-8000-000000000003',
    ownerId: SEED_CUSTOMERS[1].id,
    registrationNumber: 'TEST003',
    make: 'Fictional Motors',
    model: 'Model Three',
    manufactureYear: 2019,
    fuelType: 'HYBRID',
    transmission: 'AUTOMATIC',
  }),
]);

export const GARAGE_CONFIGURATION = Object.freeze({
  id: 1,
  timeZone: 'Europe/London',
  operatingDays: 'MON-FRI',
  openingTime: '09:00',
  closingTime: '17:00',
  horizonDays: 60,
  depositPercent: 10,
  selfCancelMinutes: 120,
  maxActiveBookings: 2,
  maxCheckoutHolds: 1,
  noShowGraceMinutes: 30,
});

export function assertSeedEnvironment(environment = process.env) {
  if (environment.NODE_ENV === 'production') {
    throw new Error('Refusing to seed a production environment.');
  }
  if (!ALLOWED_ENVIRONMENTS.has(environment.NODE_ENV)) {
    throw new Error('Seed requires NODE_ENV=development or NODE_ENV=test.');
  }
  if (environment.SEED_DATABASE !== 'true') {
    throw new Error('Seed requires explicit SEED_DATABASE=true authorization.');
  }
  if (!environment.DATABASE_URL) throw new Error('Seed requires DATABASE_URL.');

  let databaseUrl;
  try {
    databaseUrl = new URL(environment.DATABASE_URL);
  } catch {
    throw new Error('Seed requires a valid DATABASE_URL.');
  }
  if (databaseUrl.protocol !== 'postgres:' && databaseUrl.protocol !== 'postgresql:') {
    throw new Error('Seed requires a PostgreSQL DATABASE_URL.');
  }
  if (!LOCAL_DATABASE_HOSTS.has(databaseUrl.hostname)) {
    throw new Error('Seed is restricted to localhost or the local Docker database service.');
  }
  const databaseName = decodeURIComponent(databaseUrl.pathname.slice(1));
  if (databaseName !== APPROVED_DATABASE_NAMES[environment.NODE_ENV]) {
    throw new Error(
      `Seed requires the approved ${environment.NODE_ENV} database ${APPROVED_DATABASE_NAMES[environment.NODE_ENV]}.`,
    );
  }
  return true;
}

function requiredFixtureIds(fixtures) {
  for (const key of ['CUSTOMER', 'TECHNICIAN', 'GARAGE_ADMIN', 'TECH_ADMIN', 'SUPER_ADMIN']) {
    if (
      fixtures[key]?.id !== AUTH_FIXTURES[key].id ||
      fixtures[key]?.role !== AUTH_FIXTURES[key].role
    ) {
      throw new Error(`Authentication fixture ${key} does not match the shared contract.`);
    }
  }
}

// T-38.2: seeded accounts sign in through the real sign-in pages. SEED_USER_PASSWORD (from
// .env, never committed) is the one password every seeded account gets. Without it each
// account gets an unusable random password, as before. Staff still need the emailed code
// (Mailpit), and the super admin waits for break-glass sign-in (T-73.4).
const MIN_SEED_PASSWORD_LENGTH = 12; // the same minimum as every other password (US-AUTH-01)

export function seedSignInPassword(environment = process.env) {
  const chosen = environment.SEED_USER_PASSWORD;
  if (chosen === undefined || chosen === '') return undefined;
  if (chosen.length < MIN_SEED_PASSWORD_LENGTH) {
    throw new Error(`SEED_USER_PASSWORD must be at least ${MIN_SEED_PASSWORD_LENGTH} characters.`);
  }
  return chosen;
}

async function insertUser(client, user, passwordHasher, now, chosen) {
  const passwordHash = await passwordHasher(chosen ?? randomBytes(32).toString('base64url'));
  const recoveryCodeHash =
    user.role === 'SUPER_ADMIN'
      ? await passwordHasher(randomBytes(32).toString('base64url'))
      : null;
  await client.query(
    `INSERT INTO app_user
      (id, email, password_hash, role, status, email_verified_at, recovery_code_hash,
       failed_login_count, locked_until, created_at, last_login_at)
     VALUES ($1, $2, $3, $4, 'ACTIVE', $5, $6, 0, NULL, $5, NULL)
     ON CONFLICT (id) DO NOTHING`,
    [user.id, user.email, passwordHash, user.role, now, recoveryCodeHash],
  );
}

async function insertCustomerProfile(client, customer, now) {
  await client.query(
    `INSERT INTO customer_profile
      (user_id, full_name, phone_number, billing_address, created_at, updated_at, anonymised_at)
     VALUES ($1, $2, $3, NULL, $4, $4, NULL)
     ON CONFLICT (user_id) DO NOTHING`,
    [customer.id, customer.fullName, customer.phoneNumber, now],
  );
}

async function insertStaffProfile(client, staff, now) {
  await client.query(
    `INSERT INTO staff_profile (user_id, full_name, created_by, created_at)
     VALUES ($1, $2, $3, $4)
     ON CONFLICT (user_id) DO NOTHING`,
    [staff.id, staff.fullName, AUTH_FIXTURES.TECH_ADMIN.id, now],
  );
}

/**
 * Populate a local development/test database using an injected transaction.
 * The shared src/shared/db.js implementation is supplied by issue #33.
 */
export async function seedDatabase({
  db,
  passwordHasher,
  fixtures = AUTH_FIXTURES,
  now = () => new Date(),
  environment = process.env,
}) {
  if (!db || typeof db.withTransaction !== 'function') {
    throw new TypeError('db.withTransaction is required.');
  }
  if (typeof passwordHasher !== 'function') throw new TypeError('passwordHasher is required.');
  assertSeedEnvironment(environment);
  requiredFixtureIds(fixtures);
  const chosen = seedSignInPassword(environment);

  return db.withTransaction(async (client) => {
    const timestamp = now();
    for (const user of [...SEED_CUSTOMERS, ...SEED_STAFF])
      await insertUser(client, user, passwordHasher, timestamp, chosen);
    for (const customer of SEED_CUSTOMERS) await insertCustomerProfile(client, customer, timestamp);
    for (const staff of SEED_STAFF) await insertStaffProfile(client, staff, timestamp);

    await client.query(
      `INSERT INTO garage_config
        (id, time_zone, operating_days, opening_time, closing_time, horizon_days,
         deposit_percent, self_cancel_minutes, max_active_bookings,
         max_checkout_holds, no_show_grace_minutes, updated_at, updated_by, contact_phone, contact_email, contact_address)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, '+447700900123', 'hello@garage.example.test', '1 Test Street, Testtown TE1 1ST')
       ON CONFLICT (id) DO NOTHING`,
      [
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
        timestamp,
        AUTH_FIXTURES.GARAGE_ADMIN.id,
      ],
    );

    for (const service of SEED_SERVICES) {
      await client.query(
        `INSERT INTO service_type
          (id, name, description, duration_minutes, price_pence, is_active, created_at, updated_at)
         VALUES ($1, $2, $3, $4, $5, TRUE, $6, $6)
         ON CONFLICT (id) DO NOTHING`,
        [
          service.id,
          service.name,
          service.description,
          service.durationMinutes,
          service.pricePence,
          timestamp,
        ],
      );
    }

    for (const bayNumber of [1, 2, 3, 4]) {
      await client.query(
        `INSERT INTO bay (bay_number, is_active, created_at, deactivated_at)
         VALUES ($1, TRUE, $2, NULL)
         ON CONFLICT (bay_number) DO NOTHING`,
        [bayNumber, timestamp],
      );
    }

    for (const vehicle of SEED_VEHICLES) {
      await client.query(
        `INSERT INTO vehicle
          (id, owner_id, registration_number, make, model, manufacture_year,
           fuel_type, transmission, last_known_mileage, vin, created_at, updated_at, archived_at)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, NULL, NULL, $9, $9, NULL)
         ON CONFLICT (id) DO NOTHING`,
        [
          vehicle.id,
          vehicle.ownerId,
          vehicle.registrationNumber,
          vehicle.make,
          vehicle.model,
          vehicle.manufactureYear,
          vehicle.fuelType,
          vehicle.transmission,
          timestamp,
        ],
      );
    }
    return {
      users: SEED_CUSTOMERS.length + SEED_STAFF.length,
      customers: SEED_CUSTOMERS.length,
      staff: SEED_STAFF.length,
      services: SEED_SERVICES.length,
      bays: 4,
      vehicles: SEED_VEHICLES.length,
      signInReady: chosen !== undefined,
    };
  });
}
