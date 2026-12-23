import assert from 'node:assert/strict';
import { test } from 'node:test';
import { currentJobDay, findAssignedJob, listAssignedJobs } from '../technician-repository.js';

const technicianId = '00000000-0000-4000-8000-000000000001';
const bookingId = '00000000-0000-4000-8000-000000000002';

test('US-BK-09 [Sec]: list reads bind the session identity, date and status as parameters', async () => {
  const db = {
    query: async (text, values) => {
      assert.match(text, /b\.technician_id = \$1::uuid/);
      assert.match(text, /b\.day = \$2::date/);
      assert.match(text, /b\.status = \$3::text/);
      assert.doesNotMatch(text, /SELECT \*|balance|deposit|price|invoice|token/i);
      assert.deepEqual(values, [technicianId, '2099-01-05', 'CONFIRMED']);
      return { rows: [] };
    },
  };
  assert.deepEqual(
    await listAssignedJobs(technicianId, { day: '2099-01-05', status: 'CONFIRMED' }, db),
    [],
  );
});

test('US-BK-09 AC2: a direct read is scoped to both job and technician, including when not found', async () => {
  const db = {
    query: async (text, values) => {
      assert.match(text, /b\.id = \$1::uuid AND b\.technician_id = \$2::uuid/);
      assert.deepEqual(values, [bookingId, technicianId]);
      return { rows: [] };
    },
  };
  assert.equal(await findAssignedJob(bookingId, technicianId, db), undefined);
});

test('US-BK-09 AC3: unexpected database columns cannot leak through the repository result', async () => {
  const db = {
    query: async () => ({
      rows: [
        {
          id: bookingId,
          day: '2099-01-05',
          start_at: new Date('2099-01-05T09:00:00Z'),
          end_at: new Date('2099-01-05T10:00:00Z'),
          bay_number: 1,
          service_name_snapshot: 'Synthetic service',
          registration_snapshot: 'EX09ABC',
          status: 'CONFIRMED',
          vehicle_id: null,
          admin_note: 'Synthetic job note',
          gateway_payment_token_encrypted: 'PRIVATE_TOKEN',
          balance_pence: 999999,
          customer_email: 'PRIVATE_EMAIL',
        },
      ],
    }),
  };
  const result = await findAssignedJob(bookingId, technicianId, db);
  assert.equal(result.startAt, '2099-01-05T09:00:00.000Z');
  assert.doesNotMatch(JSON.stringify(result), /PRIVATE_TOKEN|PRIVATE_EMAIL|999999|balance_pence/);
});

test('US-BK-09 / BR-45: today uses the database clock and the configured time zone', async () => {
  const db = {
    query: async (text, values) => {
      assert.match(text, /now\(\) AT TIME ZONE \$1/);
      assert.deepEqual(values, ['Europe/London']);
      return { rows: [{ day: '2099-01-05' }] };
    },
  };
  assert.equal(await currentJobDay('Europe/London', db), '2099-01-05');
});
