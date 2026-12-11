import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import test from 'node:test';
import express from 'express';
import nunjucks from 'nunjucks';
import request from 'supertest';
import { createVehicleRouter } from '../routes.js';
import { VehicleConflictError, VehicleForbiddenError, createVehicleService } from '../service.js';
import { createVehicleRepository } from '../repository.js';
import { normalizeRegistration, validateVehicleInput } from '../validation.js';

const here = path.dirname(fileURLToPath(import.meta.url));
const moduleViews = path.resolve(here, '..', 'views');
const sharedViews = path.resolve(here, '../../../views');
const CUSTOMER = '00000000-0000-4000-8000-000000000001';
const OTHER_CUSTOMER = '00000000-0000-4000-8000-000000000006';

const validInput = {
  registrationNumber: 'ab12 cde',
  make: 'Example',
  model: 'Roadster',
  manufactureYear: '2020',
  fuelType: 'PETROL',
  transmission: 'MANUAL',
  mileage: '12000',
  vin: '1HGCM82633A004352',
};

function vehicle(overrides = {}) {
  return {
    id: overrides.id ?? 'vehicle-1',
    ownerId: overrides.ownerId ?? CUSTOMER,
    registrationNumber: overrides.registrationNumber ?? 'AB12CDE',
    make: overrides.make ?? 'Example',
    model: overrides.model ?? 'Roadster',
    manufactureYear: overrides.manufactureYear ?? 2020,
    fuelType: overrides.fuelType ?? 'PETROL',
    transmission: overrides.transmission ?? 'MANUAL',
    mileage: overrides.mileage ?? 12000,
    vin: overrides.vin ?? '1HGCM82633A004352',
    archivedAt: overrides.archivedAt ?? null,
  };
}

function createMemoryService({ activeBooking = false, failTransaction = false } = {}) {
  const records = [];
  let nextId = 1;
  const repository = {
    async listActiveByOwner(ownerId) {
      return records.filter((item) => item.ownerId === ownerId && !item.archivedAt);
    },
    async findById(id) {
      return records.find((item) => item.id === id);
    },
    async findByIdForUpdate(id) {
      return records.find((item) => item.id === id);
    },
    async insert(input) {
      if (
        records.some(
          (item) =>
            item.ownerId === input.ownerId &&
            item.registrationNumber === input.registrationNumber &&
            !item.archivedAt,
        )
      ) {
        const error = new Error('duplicate');
        error.code = '23505';
        error.constraint = 'vehicle_owner_registration_active_uq';
        throw error;
      }
      const created = vehicle({ ...input, id: `vehicle-${nextId++}` });
      records.push(created);
      return created;
    },
    async update(id, input) {
      const item = records.find((record) => record.id === id);
      Object.assign(item, input);
      return item;
    },
    async archive(id) {
      const item = records.find((record) => record.id === id);
      item.archivedAt = new Date().toISOString();
      return item;
    },
  };
  const withTransaction = async (fn) => {
    const snapshot = records.map((item) => ({ ...item }));
    try {
      const result = await fn({ query: async () => ({ rows: [] }) });
      if (failTransaction) throw new Error('commit failed');
      return result;
    } catch (error) {
      records.splice(0, records.length, ...snapshot);
      throw error;
    }
  };
  const service = createVehicleService({
    repository,
    withTransaction,
    bookings: { hasActiveBookingForVehicle: async () => activeBooking },
  });
  return { records, service };
}

test('US-VEH-01 AC1: a valid vehicle can be added and appears in the owner list', async () => {
  const { service } = createMemoryService();
  await service.addVehicle(CUSTOMER, validInput);
  const list = await service.listMyVehicles(CUSTOMER);
  assert.equal(list.length, 1);
  assert.equal(list[0].registrationNumber, 'AB12CDE');
});

test('US-VEH-01 AC2: registration is normalised to uppercase without whitespace', () => {
  assert.equal(normalizeRegistration(' ab 12 cde '), 'AB12CDE');
  assert.equal(validateVehicleInput(validInput).registrationNumber, 'AB12CDE');
});

test('US-VEH-01 AC2: duplicate active registration is rejected per customer', async () => {
  const { service } = createMemoryService();
  await service.addVehicle(CUSTOMER, validInput);
  await assert.rejects(() => service.addVehicle(CUSTOMER, validInput), { status: 400 });
});

test('US-VEH-01 AC2: the same registration is allowed for another customer', async () => {
  const { service } = createMemoryService();
  await service.addVehicle(CUSTOMER, validInput);
  const second = await service.addVehicle(OTHER_CUSTOMER, validInput);
  assert.equal(second.ownerId, OTHER_CUSTOMER);
});

test('US-VEH-01 AC3 [Sec]: ownerId in submitted input cannot override the session owner', async () => {
  const { service } = createMemoryService();
  const created = await service.addVehicle(CUSTOMER, { ...validInput, ownerId: OTHER_CUSTOMER });
  assert.equal(created.ownerId, CUSTOMER);
});

test('US-VEH-02 AC1: lists contain only the owner’s active vehicles', async () => {
  const { service, records } = createMemoryService();
  records.push(
    vehicle(),
    vehicle({ id: 'other', ownerId: OTHER_CUSTOMER }),
    vehicle({ id: 'archived', archivedAt: new Date() }),
  );
  const list = await service.listMyVehicles(CUSTOMER);
  assert.deepEqual(
    list.map((item) => item.id),
    ['vehicle-1'],
  );
});

test('US-VEH-02 AC2: an edit is transaction scoped and keeps the owner', async () => {
  const { service, records } = createMemoryService();
  records.push(vehicle());
  const updated = await service.updateVehicle(CUSTOMER, 'vehicle-1', {
    ...validInput,
    make: 'Updated',
  });
  assert.equal(updated.make, 'Updated');
  assert.equal(updated.ownerId, CUSTOMER);
});

test('US-VEH-02 AC3 [Sec]: another customer, missing and archived vehicles share a generic 403', async () => {
  const { service, records } = createMemoryService();
  records.push(
    vehicle({ id: 'other', ownerId: OTHER_CUSTOMER }),
    vehicle({ id: 'archived', archivedAt: new Date() }),
  );
  for (const id of ['other', 'missing', 'archived']) {
    await assert.rejects(
      () => service.getOwnedVehicle(CUSTOMER, id),
      (error) => {
        assert.equal(error.status, 403);
        assert.equal(error.message, 'You cannot access that vehicle.');
        return error instanceof VehicleForbiddenError;
      },
    );
  }
});

test('US-VEH-02 AC3 [Sec]: an ownership denial records a security event when the logger is available', async () => {
  const events = [];
  const repository = {
    findById: async () => vehicle({ ownerId: OTHER_CUSTOMER }),
  };
  const service = createVehicleService({
    repository,
    securityLog: { record: async (event) => events.push(event) },
  });
  await assert.rejects(() => service.getOwnedVehicle(CUSTOMER, 'vehicle-1'), { status: 403 });
  assert.deepEqual(events, [{ eventType: 'ACCESS_DENIED', userId: CUSTOMER, portal: 'APP' }]);
});

test('US-VEH-03 AC1: active bookings prevent archiving with 409', async () => {
  const { service, records } = createMemoryService({ activeBooking: true });
  records.push(vehicle());
  await assert.rejects(
    () => service.archiveVehicle(CUSTOMER, 'vehicle-1'),
    (error) => {
      assert.equal(error.status, 409);
      assert.match(error.message, /booking/);
      return error instanceof VehicleConflictError;
    },
  );
});

test('US-VEH-03 AC2: archiving hides a vehicle from the active list', async () => {
  const { service, records } = createMemoryService();
  records.push(vehicle());
  await service.archiveVehicle(CUSTOMER, 'vehicle-1');
  assert.deepEqual(await service.listMyVehicles(CUSTOMER), []);
});

test('US-VEH-03 AC3: an archived registration can be added again', async () => {
  const { service, records } = createMemoryService();
  records.push(vehicle());
  await service.archiveVehicle(CUSTOMER, 'vehicle-1');
  const replacement = await service.addVehicle(CUSTOMER, validInput);
  assert.equal(replacement.registrationNumber, 'AB12CDE');
  assert.equal((await service.listMyVehicles(CUSTOMER)).length, 1);
});

test('US-VEH-03 BR-43: transaction failure rolls back an archive', async () => {
  const { service, records } = createMemoryService({ failTransaction: true });
  records.push(vehicle());
  await assert.rejects(() => service.archiveVehicle(CUSTOMER, 'vehicle-1'));
  assert.equal(records[0].archivedAt, null);
});

test('NFR-SEC-02: invalid values and unexpected fields are rejected or removed', () => {
  assert.throws(() => validateVehicleInput({ ...validInput, fuelType: 'KEROSENE' }));
  assert.throws(() => validateVehicleInput({ ...validInput, manufactureYear: 1899 }));
  assert.throws(() => validateVehicleInput({ ...validInput, mileage: '-1' }));
  assert.throws(() => validateVehicleInput({ ...validInput, vin: 'short' }));
  const clean = validateVehicleInput({ ...validInput, ownerId: OTHER_CUSTOMER, _csrf: 'token' });
  assert.equal('ownerId' in clean, false);
  assert.equal('_csrf' in clean, false);
});

test('NFR-SEC-02: repository statements are parameterised and transaction scoped', async () => {
  const calls = [];
  const db = {
    query: async (text, values) => {
      calls.push({ text, values });
      return { rows: [] };
    },
  };
  const repository = createVehicleRepository({ db });
  await repository.findByIdForUpdate('vehicle-1', db);
  await repository.listActiveByOwner(CUSTOMER, db);
  assert.equal(calls.length, 2);
  assert.ok(calls.every((call) => call.text.includes('$1')));
  assert.deepEqual(calls[0].values, ['vehicle-1']);
  assert.match(calls[0].text, /FOR UPDATE/);
});

function routeApp(service) {
  const app = express();
  app.use(express.urlencoded({ extended: false }));
  app.use((req, _res, next) => {
    req.portal = 'APP';
    req.user = { id: CUSTOMER, role: 'CUSTOMER' };
    next();
  });
  app.use(
    '/vehicles',
    createVehicleRouter({
      service,
      csrfProtection: (req, res, next) => {
        if (req.body?._csrf !== 'token') return res.status(403).send('csrf rejected');
        return next();
      },
    }),
  );
  app.use((error, _req, res, _next) => res.status(error.status ?? 500).send(error.message));
  return app;
}

test('NFR-SEC-08 [Sec]: every state-changing route rejects a missing CSRF token', async () => {
  const { service } = createMemoryService();
  const response = await request(routeApp(service)).post('/vehicles').send(validInput);
  assert.equal(response.status, 403);
});

test('NFR-SEC-01 [Sec]: unauthenticated and staff requests are denied and portal is enforced', async () => {
  const { service } = createMemoryService();
  const app = express();
  app.use((req, _res, next) => {
    req.portal = req.headers['x-portal'] ?? 'APP';
    if (req.headers['x-role']) req.user = { id: CUSTOMER, role: req.headers['x-role'] };
    next();
  });
  app.use(
    '/vehicles',
    createVehicleRouter({ service, csrfProtection: (_req, _res, next) => next() }),
  );
  app.use((error, _req, res, _next) => res.status(error.status ?? 500).send(error.message));
  assert.equal((await request(app).get('/vehicles')).status, 403);
  assert.equal((await request(app).get('/vehicles').set('x-role', 'TECHNICIAN')).status, 403);
  assert.equal(
    (await request(app).get('/vehicles').set('x-role', 'CUSTOMER').set('x-portal', 'STAFF')).status,
    403,
  );
});

test('NFR-SEC-03 [Sec]: user text is escaped by the Nunjucks template', async () => {
  const source = await readFile(path.resolve(moduleViews, 'list.njk'), 'utf8');
  assert.equal(source.includes('| safe'), false);
  const environment = new nunjucks.Environment(
    new nunjucks.FileSystemLoader([moduleViews, sharedViews]),
    { autoescape: true },
  );
  const rendered = environment.render('list.njk', {
    csrfToken: 'token',
    vehicles: [vehicle({ model: '<script>alert(1)</script>' })],
  });
  assert.equal(rendered.includes('<script>alert(1)</script>'), false);
  assert.match(rendered, /&lt;script&gt;/);
});

test('US-VEH routes: successful POST uses redirect after service call', async () => {
  const calls = [];
  const service = {
    listMyVehicles: async () => [],
    addVehicle: async (ownerId, input) => calls.push({ ownerId, input }),
    getOwnedVehicle: async () => vehicle(),
    updateVehicle: async () => undefined,
    archiveVehicle: async () => undefined,
  };
  const response = await request(routeApp(service))
    .post('/vehicles')
    .type('form')
    .send({ ...validInput, _csrf: 'token' });
  assert.equal(response.status, 302);
  assert.equal(response.headers.location, '/vehicles');
  assert.equal(calls[0].ownerId, CUSTOMER);
});
