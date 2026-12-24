import { randomUUID } from 'node:crypto';
import { after, beforeEach } from 'node:test';
import request from 'supertest';
import { createOwnSchema } from '../../../bookings/tests/helpers/own-schema.js';
import { signInAs } from '../../../../../tests/helpers/sign-in-as.js';
import { ensureGarageConfig } from '../../../../../tests/helpers/garage-config.js';

const tables = [
  'app_user',
  'staff_profile',
  'session',
  'security_event',
  'garage_config',
  'bay',
  'booking',
  'vehicle',
  'payment_transaction',
  'invoice',
  'audit_event',
  'calendar_day',
];
const own = await createOwnSchema('admin_bookings', tables);
export const { pool } = await import('../../../../shared/db.js');
const { createApp } = await import('../../../../app.js');
export const app = createApp();
export const host = new URL(process.env.STAFF_BASE_URL).host;
export const customerHost = new URL(process.env.APP_BASE_URL).host;
export const admin = { id: randomUUID(), role: 'GARAGE_ADMIN' };
export const tech = { id: randomUUID(), role: 'TECHNICIAN' };
export const path = '/admin/bookings';

after(async () => {
  await pool.end();
  await own.drop();
});
beforeEach(async () => {
  await pool.query(`TRUNCATE ${tables.join(', ')}`);
  await ensureGarageConfig(pool.query.bind(pool));
  await pool.query('INSERT INTO bay(bay_number) VALUES (1),(2)');
  for (const user of [admin, tech]) {
    await pool.query("INSERT INTO app_user(id,email,role,status) VALUES ($1,$2,$3,'ACTIVE')", [
      user.id,
      user.id + '@test.invalid',
      user.role,
    ]);
    await pool.query('INSERT INTO staff_profile(user_id,full_name) VALUES ($1,$2)', [
      user.id,
      user === tech ? 'Alex Example' : 'Sam Admin',
    ]);
  }
});

/** Authenticated synthetic staff session. */
export function agent(user = admin) {
  return signInAs(request.agent(app), user);
}

/** Seed a booking with a London-local start. */
export async function booking({
  status = 'CONFIRMED',
  day = '2027-07-05',
  hour = 9,
  bay = 1,
  reg = 'AB12CDE',
  service = 'Full service',
} = {}) {
  const id = randomUUID();
  await pool.query(
    `INSERT INTO booking(id, customer_id,vehicle_id,created_by,service_type_id,service_name_snapshot,
 duration_minutes_snapshot,price_pence_snapshot,deposit_pence,balance_pence,registration_snapshot,
 day,start_at,end_at,bay_number,technician_id,status,balance_status)
 SELECT $1,$2,$3,$2,$4,$5,60,6000,600,5400,$6,$7,t,t+interval '1 hour',$9,$10,$11,'DEPOSIT_PAID'
 FROM (SELECT ($7::date+make_time($8,0,0)) AT TIME ZONE 'Europe/London' AS t) slot`,
    [id, randomUUID(), randomUUID(), randomUUID(), service, reg, day, hour, bay, tech.id, status],
  );
  await pool.query(
    `INSERT INTO vehicle(id,owner_id,registration_number,make,model,manufacture_year,fuel_type,transmission,last_known_mileage,vin)
    SELECT vehicle_id,customer_id,registration_snapshot,'Ford','Focus',2019,'PETROL','MANUAL',42000,'TEST1234567890123' FROM booking WHERE id=$1`,
    [id],
  );
  return id;
}
