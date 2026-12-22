// A schema of the test's own for tests that need several real connections at once
// (temporary tables live on one connection). Copies the named public tables, empty,
// into a fresh schema on garage_test and points DATABASE_URL at it, so the shared pool
// imported afterwards uses it. drop() removes it. Public tables are never touched.
import assert from 'node:assert/strict';
import pg from 'pg';

/**
 * Call before importing shared/db.js.
 * @param {string} prefix lower-case letters, digits and _, e.g. 't40_alloc'
 * @param {string[]} tables public tables to copy; service_type is handled separately
 * @param {{ sequences?: string[] }} [options] sequences to create fresh in the schema
 * @returns {Promise<{ schema: string, drop: () => Promise<void> }>}
 */
export async function createOwnSchema(prefix, tables, { sequences = [] } = {}) {
  assert.match(prefix, /^[a-z][a-z0-9_]*$/);
  const url = new URL(process.env.DATABASE_URL);
  assert.equal(url.pathname, '/garage_test', 'Run against garage_test only');
  const schema = `${prefix}_${process.pid}`;

  const admin = new pg.Client({ connectionString: url.toString() });
  await admin.connect();
  await admin.query(`CREATE SCHEMA ${schema}`);
  for (const table of tables) {
    await admin.query(`CREATE TABLE ${schema}.${table} (LIKE public.${table} INCLUDING ALL)`);
  }
  // As in booking-steps.test.js: copied without its indexes, then given its primary key.
  await admin.query(`
    CREATE TABLE ${schema}.service_type (LIKE public.service_type INCLUDING DEFAULTS INCLUDING CONSTRAINTS);
    ALTER TABLE ${schema}.service_type ADD PRIMARY KEY (id);
  `);

  for (const sequence of sequences) {
    await admin.query(`CREATE SEQUENCE ${schema}.${sequence}`);
  }

  url.searchParams.set('options', `-c search_path=${schema}`);
  process.env.DATABASE_URL = url.toString();
  process.env.APP_BASE_URL ??= 'http://app.localhost';
  process.env.STAFF_BASE_URL ??= 'http://staff.localhost';
  process.env.SESSION_SECRET ??= 'test-only-session-value';

  return {
    schema,
    drop: async () => {
      await admin.query(`DROP SCHEMA ${schema} CASCADE`);
      await admin.end();
    },
  };
}
