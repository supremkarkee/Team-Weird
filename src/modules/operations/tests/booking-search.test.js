import assert from 'node:assert/strict';
import { test } from 'node:test';
import request from 'supertest';
import { app, agent, booking, host, customerHost, tech, path } from './helpers/admin-bookings.js';

test('US-GAD-01 AC1: W-30 combines inclusive filters, shows London times and prioritises flags', async () => {
  await booking();
  await booking({
    hour: 14,
    bay: 2,
    status: 'REASSIGNMENT_REQUIRED',
    reg: 'XY45ZZZ',
    service: 'Oil change',
  });
  const client = await agent();
  const all = await client
    .get(path)
    .set('Host', host)
    .expect(200)
    .expect('Cache-Control', /no-store/);
  assert.match(all.text, /XY45ZZZ[\s\S]*AB12CDE/);
  const filters = {
    fromDay: '2027-07-05',
    toDay: '2027-07-05',
    status: 'CONFIRMED',
    technicianId: tech.id,
    bayNumber: '1',
    registrationNumber: 'ab12 cde',
  };
  const page = await client.get(path).set('Host', host).query(filters).expect(200);
  assert.match(
    page.text,
    /09:00[\s\S]*AB12CDE[\s\S]*Full service[\s\S]*Alex Example[\s\S]*Deposit paid/i,
  );
  assert.doesNotMatch(page.text, /XY45ZZZ/);
  for (const change of [
    { bayNumber: '2' },
    { registrationNumber: 'ZZ99XXX' },
    { status: 'COMPLETED' },
    { technicianId: '11111111-1111-4111-8111-111111111111' },
  ]) {
    await client
      .get(path)
      .set('Host', host)
      .query({ ...filters, ...change })
      .expect(200)
      .expect(/No bookings match/);
  }
});

test('US-GAD-01 AC3 [Sec]: SQL punctuation is inert, validation fails closed and snapshots are escaped', async () => {
  await booking({ service: '<script>private()</script>' });
  const client = await agent();
  for (const query of [
    { registrationNumber: "' OR 1=1 --" },
    { bayNumber: '1;DROP TABLE booking' },
    { fromDay: '2027-02-30' },
    { fromDay: '2027-01-02', toDay: '2027-01-01' },
    { status: ['CONFIRMED', 'NO_SHOW'] },
    { other: 'x' },
  ]) {
    const result = await client.get(path).set('Host', host).query(query).expect(400);
    assert.doesNotMatch(result.text, /AB12CDE|<script>private/);
  }
  await client
    .get(path)
    .set('Host', host)
    .query({ registrationNumber: '', bayNumber: '' })
    .expect(200)
    .expect(/&lt;script&gt;/);
});

test('W-30 [Sec]: staff garage admin only', async () => {
  await request(app).get(path).set('Host', customerHost).expect(404);
  await request(app).get(path).set('Host', host).expect(403);
  await (await agent(tech)).get(path).set('Host', host).expect(403);
});
