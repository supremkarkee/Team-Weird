// T95.1 staff reads use real PostgreSQL fixtures. Every fixture is created in
// a transaction that is rolled back, and the suite refuses non-test databases.
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { after, before, test } from 'node:test';
import { closePool, pool, withTransaction } from '../../../shared/db.js';
import { listActiveTechnicians } from '../index.js';

before(async () => {
  assert.equal(process.env.NODE_ENV, 'test', 'Staff read tests require NODE_ENV=test');
  const { rows } = await pool.query('SELECT current_database() AS name');
  assert.equal(
    rows[0].name,
    'garage_test',
    'Staff read tests require the isolated garage_test database',
  );
});

after(() => closePool());

async function createFixture(db) {
  const activeA = randomUUID();
  const activeB = randomUUID();
  const disabled = randomUUID();
  const deleted = randomUUID();
  const garageAdmin = randomUUID();
  const users = [
    [activeA, 'T95.1 Active A', 'TECHNICIAN', 'ACTIVE'],
    [activeB, 'T95.1 Active B', 'TECHNICIAN', 'ACTIVE'],
    [disabled, 'T95.1 Disabled', 'TECHNICIAN', 'DISABLED'],
    [deleted, 'T95.1 Deleted', 'TECHNICIAN', 'DELETED'],
    [garageAdmin, 'T95.1 Garage Admin', 'GARAGE_ADMIN', 'ACTIVE'],
  ];

  await db.query(
    `INSERT INTO app_user (id, email, role, status)
     SELECT * FROM unnest($1::uuid[], $2::text[], $3::text[], $4::text[])`,
    [
      users.map(([id]) => id),
      users.map(([id]) => `${id}@test.invalid`),
      users.map(([, , role]) => role),
      users.map(([, , , status]) => status),
    ],
  );
  await db.query(
    `INSERT INTO staff_profile (user_id, full_name)
     SELECT * FROM unnest($1::uuid[], $2::text[])`,
    [users.map(([id]) => id), users.map(([, fullName]) => fullName)],
  );

  return { activeA, activeB, disabled, deleted, garageAdmin };
}

async function withRolledBackFixture(run) {
  const rollback = new Error('Roll back the T95.1 fixture');
  try {
    await withTransaction(async (db) => {
      const fixture = await createFixture(db);
      await run(db, fixture);
      throw rollback;
    });
  } catch (error) {
    if (error !== rollback) throw error;
  }
}

test('T95.1 staff: active technicians are included and deterministically ordered', () =>
  withRolledBackFixture(async (db, { activeA, activeB }) => {
    const result = await listActiveTechnicians({ db });
    const selected = result.filter(({ id }) => [activeA, activeB].includes(id));
    assert.deepEqual(selected, [
      { id: activeA, fullName: 'T95.1 Active A' },
      { id: activeB, fullName: 'T95.1 Active B' },
    ]);
  }));

test('T95.1 staff: disabled technicians are excluded', () =>
  withRolledBackFixture(async (db, { disabled }) => {
    const ids = (await listActiveTechnicians({ db })).map(({ id }) => id);
    assert.equal(ids.includes(disabled), false);
  }));

test('T95.1 staff: deleted technicians are excluded', () =>
  withRolledBackFixture(async (db, { deleted }) => {
    const ids = (await listActiveTechnicians({ db })).map(({ id }) => id);
    assert.equal(ids.includes(deleted), false);
  }));

test('T95.1 staff: other account roles are excluded', () =>
  withRolledBackFixture(async (db, { garageAdmin }) => {
    const ids = (await listActiveTechnicians({ db })).map(({ id }) => id);
    assert.equal(ids.includes(garageAdmin), false);
  }));

test('T95.1 staff: an empty database result is returned as an empty list', async () => {
  const db = { query: async () => ({ rows: [] }) };
  assert.deepEqual(await listActiveTechnicians({ db }), []);
});

test('T95.1 staff: sensitive account fields are never returned or selected', async () => {
  const calls = [];
  const db = {
    async query(text, values) {
      calls.push({ text, values });
      return {
        rows: [
          {
            id: '00000000-0000-4000-8000-000000000095',
            full_name: 'Safe Technician',
            email: 'must-not-return@example.invalid',
            password_hash: 'must-not-return',
            recovery_code_hash: 'must-not-return',
          },
        ],
      };
    },
  };
  const [technician] = await listActiveTechnicians({ db });
  assert.deepEqual(technician, {
    id: '00000000-0000-4000-8000-000000000095',
    fullName: 'Safe Technician',
  });
  assert.doesNotMatch(calls[0].text, /email|password_hash|recovery_code_hash|token|secret/i);
  assert.match(calls[0].text, /u\.role = 'TECHNICIAN'/);
  assert.match(calls[0].text, /u\.status = 'ACTIVE'/);
  assert.deepEqual(calls[0].values, undefined);
});

test('T95.1 staff: the supplied transaction client is used', () =>
  withRolledBackFixture(async (db, { activeA }) => {
    const result = await listActiveTechnicians({ db });
    assert.ok(result.some(({ id }) => id === activeA));
  }));

test('T95.1 staff: database errors propagate', async () => {
  const failure = new Error('synthetic staff database failure');
  const db = {
    query: async () => {
      throw failure;
    },
  };
  await assert.rejects(listActiveTechnicians({ db }), (error) => error === failure);
});
