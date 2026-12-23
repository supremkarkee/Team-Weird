import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  completionView,
  insertServiceRecord,
  markCompleted,
  setCompletionBalance,
} from '../completion-repository.js';

const id = '00000000-0000-4000-8000-000000000057';
const technicianId = '00000000-0000-4000-8000-000000000058';

test('T-57.3: zero mileage is preserved and omitted mileage is stored as null', async () => {
  const valuesSeen = [];
  const db = {
    query: async (_text, values) => {
      valuesSeen.push(values);
      return { rowCount: 1 };
    },
  };
  const booking = { id, vehicleId: null };
  await insertServiceRecord(
    booking,
    technicianId,
    { workNotes: 'Synthetic notes', mileageAtService: 0 },
    db,
  );
  await insertServiceRecord(booking, technicianId, { workNotes: 'Synthetic notes' }, db);
  assert.equal(valuesSeen[0][4], 0);
  assert.equal(valuesSeen[1][4], null);
  assert.deepEqual(valuesSeen[0].slice(0, 4), [id, null, technicianId, 'Synthetic notes']);
});

test('T-57.3 [Sec]: completion reads bind the technician and exclude unrelated database columns', async () => {
  const db = {
    query: async (_text, values) => {
      assert.deepEqual(values, [id, technicianId]);
      return {
        rows: [
          {
            status: 'COMPLETED',
            started: true,
            completion_balance: 'SETTLED',
            work_notes: 'Synthetic notes',
            mileage_at_service: 12000,
            gateway_payment_token_encrypted: 'PRIVATE_TOKEN',
            amount_pence: 9876543,
            customer_email: 'PRIVATE_EMAIL',
          },
        ],
      };
    },
  };
  const result = await completionView(id, technicianId, db);
  assert.equal(result.workNotes, 'Synthetic notes');
  assert.equal(result.mileageAtService, 12000);
  assert.doesNotMatch(JSON.stringify(result), /PRIVATE_TOKEN|PRIVATE_EMAIL|9876543|amount_pence/);
});

test('T-57.3: a refused guarded completion is reported to the service', async () => {
  const db = {
    query: async (_text, values) => {
      assert.deepEqual(values, [id, technicianId]);
      return { rowCount: 0 };
    },
  };
  assert.equal(await markCompleted(id, technicianId, db), false);
});

test('T-57.3: a conflicting balance state is reported rather than silently accepted', async () => {
  const db = {
    query: async (_text, values) => {
      assert.deepEqual(values, [id, 'SETTLED']);
      return { rowCount: 0 };
    },
  };
  assert.equal(await setCompletionBalance(id, 'SETTLED', db), false);
});
