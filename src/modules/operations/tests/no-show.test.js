import { test } from 'node:test';
import assert from 'node:assert/strict';
import { appointmentTiming } from '../booking-detail-repository.js';
import {
  agent,
  booking,
  admin,
  tech,
  host,
  path,
  pool,
  customerHost,
} from './helpers/admin-bookings.js';

async function setup(minutes, status = 'CONFIRMED') {
  const id = await booking({ status });
  await pool.query(
    `UPDATE booking SET day=(t AT TIME ZONE 'Europe/London')::date,
 start_at=t,end_at=t+interval '1 hour'
 FROM (SELECT now()-make_interval(mins=>$1) AS t) clock WHERE id=$2`,
    [minutes, id],
  );
  const client = await agent();
  const url = path + '/' + id;
  const get = () => client.get(url).set('Host', host);
  const { text } = await get().expect(200);
  const token = text.match(/name="_csrf"\s+value="([^"]+)"/)[1];
  const post = (changes = {}) =>
    client
      .post(url + '/no-show')
      .set('Host', host)
      .type('form')
      .send({ _csrf: token, ...changes });
  return { id, url, get, text, post };
}

test('BR-40: exact 30-minute boundary uses the database clock', async () => {
  const db = await pool.connect();
  try {
    await db.query('BEGIN');
    const {
      rows: [row],
    } = await db.query("SELECT date_trunc('milliseconds',now()) - interval '30 min' AS start");
    assert.equal((await appointmentTiming(row.start, 30, db)).due, true);
    assert.equal((await appointmentTiming(new Date(row.start.getTime() + 1), 30, db)).due, false);
  } finally {
    await db.query('ROLLBACK');
    db.release();
  }
});

test('US-BK-16: disabled before CFG-15 and forged early submission refused by T-94', async () => {
  const { text, post } = await setup(29);
  assert.match(text, /disabled[^>]*>Mark no-show/);
  assert.match(text, /Available 30 minutes/);
  await post({ status: 'NO_SHOW', graceMinutes: '0' })
    .expect(409)
    .expect(/grace period has not ended/);
  assert.equal((await pool.query('SELECT status FROM booking')).rows[0].status, 'CONFIRMED');
  assert.equal((await pool.query('SELECT id FROM audit_event')).rowCount, 0);
});

test('US-BK-16: CFG-15 is read on both display and submit', async () => {
  await pool.query('UPDATE garage_config SET no_show_grace_minutes=45');
  const { text, post } = await setup(35);
  assert.match(text, /Available 45 minutes/);
  await post().expect(409);
});

test('TR-07: one no-show, one audit, no charge or refund; replay rejected', async () => {
  const { id, url, text, post, get } = await setup(31);
  assert.match(text, /action="[^"]+\/no-show"/);
  assert.doesNotMatch(text, /disabled[^>]*>Mark no-show/);
  await pool.query(
    `INSERT INTO payment_transaction(booking_id,type,status,amount_pence,idempotency_key,gateway_tx_ref,gateway_payment_token_encrypted,completed_at)
 VALUES ($1,'DEPOSIT','SUCCEEDED',600,'deposit-test','test-ref','test-only',now())`,
    [id],
  );
  await post({ actor: tech.id }).expect(303).expect('Location', url);
  const page = await get().expect(200);
  assert.match(page.text, /deposit was kept and no balance was charged/);
  assert.doesNotMatch(page.text, /Mark no-show/);
  await post().expect(409);
  const {
    rows: [saved],
  } = await pool.query('SELECT status,balance_status,deposit_pence,no_show_marked_at FROM booking');
  assert.equal(saved.status, 'NO_SHOW');
  assert.equal(saved.balance_status, 'DEPOSIT_PAID');
  assert.equal(saved.deposit_pence, 600);
  assert.ok(saved.no_show_marked_at);
  assert.deepEqual(
    (await pool.query('SELECT type,status,amount_pence FROM payment_transaction')).rows,
    [{ type: 'DEPOSIT', status: 'SUCCEEDED', amount_pence: 600 }],
  );
  assert.deepEqual(
    (await pool.query('SELECT action,entity_id,actor_user_id,from_state,to_state FROM audit_event'))
      .rows,
    [
      {
        action: 'BOOKING_NO_SHOW',
        entity_id: id,
        actor_user_id: admin.id,
        from_state: 'CONFIRMED',
        to_state: 'NO_SHOW',
      },
    ],
  );
});

test('BR-40 [Sec]: no action for flagged bookings; reject missing CSRF, wrong portal and technician', async () => {
  const { url, text, post } = await setup(40, 'REASSIGNMENT_REQUIRED');
  assert.doesNotMatch(text, /Mark no-show/);
  await post().expect(409);
  await post({ _csrf: undefined }).expect(403);
  const other = await agent(tech);
  const page = await other.get('/').set('Host', host).expect(200);
  const token = page.text.match(/name="_csrf"\s+value="([^"]+)"/)[1];
  await other
    .post(url + '/no-show')
    .set('Host', host)
    .type('form')
    .send({ _csrf: token })
    .expect(403);
  const copied = await agent();
  await copied
    .post(url + '/no-show')
    .set('Host', customerHost)
    .expect(403);
  assert.equal(
    (await pool.query('SELECT status FROM booking')).rows[0].status,
    'REASSIGNMENT_REQUIRED',
  );
});
