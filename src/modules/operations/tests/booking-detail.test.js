import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  agent,
  booking,
  path,
  pool,
  host,
  tech,
  customerHost,
  app,
} from './helpers/admin-bookings.js';
import { addHistory } from './helpers/booking-history.js';
import request from 'supertest';

test('US-GAD-03 AC1/2: linked detail, vehicle, invoice and ordered booking-only history', async () => {
  const id = await booking();
  await addHistory(id);
  const client = await agent();
  const list = await client.get(path).set('Host', host).expect(200);
  assert.ok(list.text.includes(path + '/' + id));
  const { text } = await client
    .get(path + '/' + id)
    .set('Host', host)
    .expect(200)
    .expect('Cache-Control', /no-store/);
  assert.match(text, /Ford Focus[\s\S]*42000[\s\S]*TEST1234567890123/);
  assert.match(
    text,
    /INV-000123[\s\S]*Booking confirmed[\s\S]*System[\s\S]*Pending payment → Confirmed[\s\S]*Booking reassigned[\s\S]*You[\s\S]*Shift change/,
  );
  assert.doesNotMatch(
    text,
    /private-|Private address|Private customer|STAFF_CREATED|security_event/i,
  );
});

test('W-31: actions follow BR-26, BR-27, BR-36 and BR-40 in all nine states', async () => {
  const client = await agent();
  const id = await booking({ day: '2099-01-05' });
  for (const [status, move, cancel, noShow, goodwill] of [
    ['CONFIRMED', true, true, true, false],
    ['REASSIGNMENT_REQUIRED', true, true, false, false],
    ['COMPLETED', false, false, false, true],
    ['NO_SHOW', false, false, false, true],
    ['UNRESOLVED', false, false, false, true],
    ['CUSTOMER_CANCELLED', false, false, false, false],
    ['CANCELLED_ADMIN', false, false, false, false],
    ['EXPIRED', false, false, false, false],
    ['PENDING_PAYMENT', false, false, false, false],
  ]) {
    await pool.query(
      "UPDATE booking SET status=$1, expires_at=CASE WHEN $1='PENDING_PAYMENT' THEN now()+interval '5 minutes' END WHERE id=$2",
      [status, id],
    );
    const { text } = await client
      .get(path + '/' + id)
      .set('Host', host)
      .expect(200);
    assert.deepEqual(
      ['Reassign or reschedule', 'Cancel booking', 'Mark no-show', 'Goodwill refund'].map((s) =>
        text.includes(s),
      ),
      [move, cancel, noShow, goodwill],
      status,
    );
  }
});

test('US-GAD-01 AC2: garage note is escaped; empty history and invoices are explicit', async () => {
  const id = await booking({ day: '2020-01-01' });
  await pool.query(
    "UPDATE booking SET customer_id=null,vehicle_id=null,registration_snapshot=null,admin_note='<script>test</script>' WHERE id=$1",
    [id],
  );
  const { text } = await (
    await agent()
  )
    .get(path + '/' + id)
    .set('Host', host)
    .expect(200);
  assert.match(text, /&lt;script&gt;test/);
  assert.match(text, /No invoices or credit notes/);
  assert.match(text, /No booking history/);
  assert.doesNotMatch(text, /Reassign or reschedule|<script>test/);
});

test('W-31 [Sec]: staff garage admin only, missing or malformed IDs return 404', async () => {
  const url = path + '/' + (await booking());
  await request(app).get(url).set('Host', customerHost).expect(404);
  await (await agent(tech)).get(url).set('Host', host).expect(403);
  const client = await agent();
  for (const id of ['bad', '11111111-1111-4111-8111-111111111111'])
    await client
      .get(path + '/' + id)
      .set('Host', host)
      .expect(404);
});
