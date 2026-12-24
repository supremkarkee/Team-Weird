// US-BK-09: real PostgreSQL reads in an isolated garage_test schema; synthetic data only.
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { after, beforeEach, test } from 'node:test';
import request from 'supertest';
import { createOwnSchema } from './helpers/own-schema.js';
import { ensureGarageConfig } from '../../../../tests/helpers/garage-config.js';
import { signInAs } from '../../../../tests/helpers/sign-in-as.js';

const tables = [
  'app_user',
  'customer_profile',
  'session',
  'security_event',
  'garage_config',
  'service_record',
  'booking',
  'vehicle',
];
const own = await createOwnSchema('us_bk09_jobs', tables);
const { pool } = await import('../../../shared/db.js');
const { listTechnicianJobs, getTechnicianJob } = await import('../technician-service.js');
const { ForbiddenError, ValidationError } = await import('../../../shared/errors.js');
const { createApp } = await import('../../../app.js');
const app = createApp();
const staffHost = new URL(process.env.STAFF_BASE_URL).host;
const customerHost = new URL(process.env.APP_BASE_URL).host;

const technician = { id: randomUUID(), role: 'TECHNICIAN' };
const otherTechnician = { id: randomUUID(), role: 'TECHNICIAN' };
const admin = { id: randomUUID(), role: 'GARAGE_ADMIN' };
const customer = { id: randomUUID(), role: 'CUSTOMER' };
const techAdmin = { id: randomUUID(), role: 'TECH_ADMIN' };
const superAdmin = { id: randomUUID(), role: 'SUPER_ADMIN' };
const day = '2099-01-05';
let defaultVehicleId;

after(async () => {
  await pool.end();
  await own.drop();
});
beforeEach(async () => {
  await pool.query(`TRUNCATE ${tables.join(', ')}`);
  await ensureGarageConfig(pool.query.bind(pool));
  for (const user of [technician, otherTechnician, admin, customer, techAdmin, superAdmin]) {
    await pool.query(
      "INSERT INTO app_user (id,email,role,status,email_verified_at) VALUES ($1,$2,$3,'ACTIVE',now())",
      [user.id, `${user.id}@test.invalid`, user.role],
    );
  }
  await pool.query(
    `INSERT INTO customer_profile (user_id, full_name, phone_number, billing_address)
    VALUES ($1, 'PRIVATE_CUSTOMER_NAME', '+447700900123', 'PRIVATE_BILLING_ADDRESS')`,
    [customer.id],
  );
  defaultVehicleId = await vehicle();
});

async function vehicle({ fuelType = 'ELECTRIC', archived = false } = {}) {
  const id = randomUUID();
  await pool.query(
    `INSERT INTO vehicle (id, owner_id, registration_number, make, model,
      manufacture_year, fuel_type, transmission, last_known_mileage, vin, archived_at)
    VALUES ($1,$2,'EX09ABC','Synthetic make','Synthetic model',2025,$3,'AUTOMATIC',12000,
      'EXAMPLEVIN1234567', CASE WHEN $4 THEN now() END)`,
    [id, customer.id, fuelType, archived],
  );
  return id;
}

async function book({
  assignedTo = technician.id,
  selectedDay = day,
  time = '09:00',
  bay = 1,
  status = 'CONFIRMED',
  adminNote,
  vehicleId,
  serviceName = 'Synthetic service',
} = {}) {
  const id = randomUUID();
  const isAdmin = adminNote !== undefined;
  const linkedVehicle = isAdmin ? null : (vehicleId ?? defaultVehicleId);
  await pool.query(
    `INSERT INTO booking (id, customer_id, vehicle_id, created_by, admin_note,
      service_type_id, service_name_snapshot, duration_minutes_snapshot, price_pence_snapshot,
      deposit_pence, balance_pence, registration_snapshot, day, start_at, end_at,
      bay_number, technician_id, status, balance_status)
    VALUES ($1,$2,$3,$4,$5,$6,$7,60,9876543,123456,9753087,$8,$9,
      ($9::date + $10::time) AT TIME ZONE 'UTC',
      ($9::date + $10::time) AT TIME ZONE 'UTC' + interval '1 hour', $11,$12,$13,'OUTSTANDING')`,
    [
      id,
      isAdmin ? null : customer.id,
      linkedVehicle,
      isAdmin ? admin.id : customer.id,
      adminNote ?? null,
      randomUUID(),
      serviceName,
      isAdmin ? null : 'EX09ABC',
      selectedDay,
      time,
      bay,
      assignedTo,
      status,
    ],
  );
  return id;
}

test('US-BK-09 AC1: only jobs assigned to the trusted session actor are returned, in time order', async () => {
  const later = await book({ time: '11:00' });
  const earlier = await book();
  await book({ assignedTo: otherTechnician.id, bay: 2, serviceName: 'OTHER_TECHNICIAN_JOB' });
  const page = await listTechnicianJobs(
    { day, technicianId: otherTechnician.id, role: 'GARAGE_ADMIN' },
    technician,
  );
  assert.deepEqual(
    page.jobs.map((job) => job.id),
    [earlier, later],
  );
  assert.doesNotMatch(JSON.stringify(page), /OTHER_TECHNICIAN_JOB/);
});

test('US-BK-09 AC1: date and status filters combine without including another technician', async () => {
  const wanted = await book({ status: 'COMPLETED' });
  await book({ time: '10:00' });
  await book({ selectedDay: '2099-01-06', status: 'COMPLETED' });
  await book({ assignedTo: otherTechnician.id, bay: 2, status: 'COMPLETED' });
  const page = await listTechnicianJobs({ day, status: 'COMPLETED' }, technician);
  assert.deepEqual(
    page.jobs.map((job) => job.id),
    [wanted],
  );
});

test('US-BK-09 AC2 [Sec]: reassignment immediately removes the old technician access', async () => {
  const id = await book();
  assert.equal((await getTechnicianJob(id, technician)).job.id, id);
  await pool.query('UPDATE booking SET technician_id = $1 WHERE id = $2', [otherTechnician.id, id]);
  await assert.rejects(getTechnicianJob(id, technician), ForbiddenError);
  assert.deepEqual((await listTechnicianJobs({ day }, technician)).jobs, []);
  assert.equal((await getTechnicianJob(id, otherTechnician)).job.id, id);
});

test('US-BK-09 AC2 [Sec]: foreign, missing and malformed IDs are all forbidden before a vehicle read', async () => {
  const foreign = await book({ assignedTo: otherTechnician.id });
  const db = {
    query: (text, values) => {
      assert.doesNotMatch(text, /FROM vehicle/);
      return pool.query(text, values);
    },
  };
  for (const id of [foreign, randomUUID(), 'not-a-uuid']) {
    await assert.rejects(getTechnicianJob(id, technician, { db }), ForbiddenError);
  }
});

test('US-BK-09 [Sec]: other roles and malformed session identities are refused before any query', async () => {
  const db = { query: () => assert.fail('A denied actor must not reach the database') };
  for (const actor of [
    undefined,
    admin,
    customer,
    techAdmin,
    superAdmin,
    { role: 'TECHNICIAN' },
    { role: 'TECHNICIAN', id: 'not-a-uuid' },
  ]) {
    await assert.rejects(listTechnicianJobs({ day }, actor, { db }), ForbiddenError);
    await assert.rejects(getTechnicianJob(randomUUID(), actor, { db }), ForbiddenError);
  }
});

test('US-BK-09 [Sec]: invalid dates, statuses and repeated filters fail before database reads', async () => {
  const db = { query: () => assert.fail('Invalid filters must not reach the database') };
  for (const filters of [
    { day: '2099-02-30' },
    { day: '0000-01-01' },
    { day: "' OR 1=1--" },
    { day: [day, '2099-01-06'] },
    { day, status: 'NOT_A_STATUS' },
    { day, status: ['CONFIRMED', 'COMPLETED'] },
  ]) {
    await assert.rejects(listTechnicianJobs(filters, technician, { db }), ValidationError);
  }
});

test('US-BK-09 AC3 [Sec]: view data includes fuel type but no payment or customer account data', async () => {
  const id = await book();
  const page = await getTechnicianJob(id, technician);
  assert.equal(page.job.fuelType, 'ELECTRIC');
  assert.equal(page.job.registration, 'EX09ABC');
  assert.equal(page.job.vehicle.make, 'Synthetic make');
  assert.doesNotMatch(
    JSON.stringify(page),
    /balance|price|deposit|invoice|token|ownerId|customerId|technicianId|PRIVATE_|EXAMPLEVIN/,
  );
});

test('US-BK-09 / BR-46: admin bookings use their note for vehicle and fuel information', async () => {
  const note = 'Synthetic customer; AB09XYZ; Synthetic van; fuel type DIESEL';
  const id = await book({ adminNote: note });
  const { job } = await getTechnicianJob(id, technician);
  assert.equal(job.adminNote, note);
  assert.equal(job.vehicle, null);
  assert.equal(job.fuelType, null);
  assert.equal(job.registration, null);
});

test('US-BK-09: archived vehicles remain readable for an assigned historical job', async () => {
  const id = await book({
    vehicleId: await vehicle({ archived: true, fuelType: 'HYBRID' }),
    status: 'COMPLETED',
  });
  assert.equal((await getTechnicianJob(id, technician)).job.fuelType, 'HYBRID');
});

test('US-BK-09 / CFG-01: summer times display in the garage time zone', async () => {
  const id = await book({ selectedDay: '2099-07-06', time: '08:00' });
  const { job } = await getTechnicianJob(id, technician);
  assert.equal(job.startLabel, '09:00');
  assert.equal(job.endLabel, '10:00');
});

test('US-BK-09 / BR-45: a missing or empty date selects today using the database clock', async () => {
  const { rows } = await pool.query(
    "SELECT to_char(now() AT TIME ZONE 'Europe/London', 'YYYY-MM-DD') AS day",
  );
  for (const query of [{}, { day: '' }]) {
    assert.equal((await listTechnicianJobs(query, technician)).day, rows[0].day);
  }
});

test('US-BK-09: a failed vehicle read propagates instead of masquerading as an empty job list', async () => {
  await book();
  const failure = new Error('SYNTHETIC_VEHICLE_READ_FAILURE');
  const db = {
    query: (text, values) => {
      if (/FROM vehicle/.test(text)) throw failure;
      return pool.query(text, values);
    },
  };
  await assert.rejects(
    listTechnicianJobs({ day }, technician, { db }),
    (error) => error === failure,
  );
});

async function signedIn(user = technician, application = app) {
  return signInAs(request.agent(application), user);
}

test('US-BK-09 AC1 / W-26: the page shows only assigned jobs, with prominent fuel information', async () => {
  const mine = await book({ serviceName: 'MY_ASSIGNED_SERVICE' });
  const foreign = await book({
    assignedTo: otherTechnician.id,
    bay: 2,
    serviceName: 'FOREIGN_JOB_SERVICE',
  });
  const before = (await pool.query('SELECT to_jsonb(b) AS value FROM booking b ORDER BY id')).rows;
  const agent = await signedIn();
  const page = await agent
    .get(`/jobs?day=${day}&technicianId=${otherTechnician.id}&role=GARAGE_ADMIN`)
    .set('Host', staffHost)
    .expect(200);
  assert.match(page.text, /My jobs/);
  assert.match(page.text, new RegExp(`/jobs/${mine}`));
  assert.match(page.text, /MY_ASSIGNED_SERVICE/);
  assert.match(page.text, /EX09ABC/);
  assert.match(page.text, /09:00–10:00/);
  assert.match(page.text, /<td>1<\/td>/);
  assert.match(page.text, /<strong>Fuel type: ELECTRIC<\/strong>/);
  assert.match(page.text, /Europe\/London/);
  assert.doesNotMatch(page.text, new RegExp(foreign));
  assert.doesNotMatch(
    page.text,
    /FOREIGN_JOB_SERVICE|OUTSTANDING|PRIVATE_CUSTOMER_NAME|PRIVATE_BILLING_ADDRESS|EXAMPLEVIN/,
  );
  assert.equal(page.headers['cache-control'], 'private, no-store');
  assert.deepEqual(
    (await pool.query('SELECT to_jsonb(b) AS value FROM booking b ORDER BY id')).rows,
    before,
  );
});

test('US-BK-09 AC1 / W-26: filters retain their values and an empty date has an explicit empty state', async () => {
  const completed = await book({ status: 'COMPLETED', serviceName: 'COMPLETED_SERVICE' });
  const confirmed = await book({ time: '10:00', serviceName: 'CONFIRMED_SERVICE' });
  const agent = await signedIn();
  const page = await agent
    .get(`/jobs?day=${day}&status=COMPLETED`)
    .set('Host', staffHost)
    .expect(200);
  assert.match(page.text, new RegExp(`/jobs/${completed}`));
  assert.doesNotMatch(page.text, new RegExp(`/jobs/${confirmed}`));
  assert.match(page.text, /value="COMPLETED"\s+selected/);
  assert.match(page.text, /All statuses/);
  const empty = await agent.get('/jobs?day=2099-01-06').set('Host', staffHost).expect(200);
  assert.match(empty.text, /No jobs match the selected date and status/);
  assert.doesNotMatch(empty.text, /COMPLETED_SERVICE|CONFIRMED_SERVICE/);
});

test('US-BK-09 AC2 [Sec]: a previously opened URL returns 403 after reassignment', async () => {
  const id = await book({ serviceName: 'REASSIGNED_JOB_SERVICE' });
  const agent = await signedIn();
  const first = await agent.get(`/jobs/${id}`).set('Host', staffHost).expect(200);
  assert.match(first.text, /REASSIGNED_JOB_SERVICE/);
  assert.equal(first.headers['cache-control'], 'private, no-store');
  await pool.query('UPDATE booking SET technician_id = $1 WHERE id = $2', [otherTechnician.id, id]);
  const denied = await agent.get(`/jobs/${id}`).set('Host', staffHost).expect(403);
  assert.doesNotMatch(denied.text, /REASSIGNED_JOB_SERVICE/);
  assert.equal(denied.headers['cache-control'], 'private, no-store');
  const list = await agent.get(`/jobs?day=${day}`).set('Host', staffHost).expect(200);
  assert.doesNotMatch(list.text, /REASSIGNED_JOB_SERVICE/);
  const replacement = await (
    await signedIn(otherTechnician)
  )
    .get(`/jobs/${id}`)
    .set('Host', staffHost)
    .expect(200);
  assert.match(replacement.text, /REASSIGNED_JOB_SERVICE/);
  const { rows } = await pool.query(
    "SELECT count(*)::int AS count FROM security_event WHERE event_type = 'ACCESS_DENIED' AND user_id = $1",
    [technician.id],
  );
  assert.equal(rows[0].count, 1);
});

test('US-BK-09 [Sec]: guests, other staff roles and the customer portal cannot open technician routes', async () => {
  const id = await book();
  for (const path of ['/jobs', `/jobs/${id}`]) {
    await request(app).get(path).set('Host', staffHost).expect(403);
    for (const user of [admin, techAdmin, superAdmin]) {
      await (
        await signedIn(user)
      )
        .get(`${path}?role=TECHNICIAN`)
        .set('Host', staffHost)
        .expect(403);
    }
    await (await signedIn(customer)).get(path).set('Host', customerHost).expect(404);
  }
});

test('US-BK-09 AC2 [Sec]: changing a job URL or adding a technician ID cannot grant access', async () => {
  const id = await book({ assignedTo: otherTechnician.id, serviceName: 'PRIVATE_FOREIGN_SERVICE' });
  const agent = await signedIn();
  for (const candidate of [id, randomUUID(), 'not-a-uuid']) {
    const page = await agent
      .get(`/jobs/${candidate}?technicianId=${otherTechnician.id}`)
      .set('Host', staffHost)
      .expect(403);
    assert.doesNotMatch(page.text, /PRIVATE_FOREIGN_SERVICE|Fuel type: ELECTRIC/);
  }
});

test('US-BK-09 AC3 [Sec]: service, vehicle and admin-note text is escaped on both pages', async () => {
  const mine = await book({ serviceName: '<script>service()</script>' });
  await pool.query('UPDATE vehicle SET make = $1 WHERE id = $2', [
    '<script>vehicle()</script>',
    defaultVehicleId,
  ]);
  const adminJob = await book({
    time: '10:00',
    adminNote: '<script>note()</script> fuel type DIESEL',
  });
  const agent = await signedIn();
  const page = await agent.get(`/jobs?day=${day}`).set('Host', staffHost).expect(200);
  assert.match(page.text, /&lt;script&gt;service\(\)&lt;\/script&gt;/);
  assert.match(page.text, /&lt;script&gt;vehicle\(\)&lt;\/script&gt;/);
  assert.match(page.text, /&lt;script&gt;note\(\)&lt;\/script&gt; fuel type DIESEL/);
  assert.doesNotMatch(page.text, /<script>/);
  const detail = await agent.get(`/jobs/${mine}`).set('Host', staffHost).expect(200);
  assert.match(detail.text, /&lt;script&gt;service\(\)&lt;\/script&gt;/);
  assert.match(detail.text, /&lt;script&gt;vehicle\(\)&lt;\/script&gt;/);
  const note = await agent.get(`/jobs/${adminJob}`).set('Host', staffHost).expect(200);
  assert.match(note.text, /Vehicle and fuel information/);
  assert.match(note.text, /&lt;script&gt;note\(\)&lt;\/script&gt; fuel type DIESEL/);
  assert.doesNotMatch(
    detail.text + note.text,
    /<script>|OUTSTANDING|PRIVATE_CUSTOMER_NAME|PRIVATE_BILLING_ADDRESS/,
  );
});

test('US-BK-09: failed vehicle reads produce the generic error page without leaking database details', async () => {
  await book();
  const db = {
    query: (text, values) => {
      if (/FROM vehicle/.test(text)) throw new Error('SYNTHETIC_DATABASE_FAILURE');
      return pool.query(text, values);
    },
  };
  const agent = await signedIn(technician, createApp({ db }));
  const page = await agent.get(`/jobs?day=${day}`).set('Host', staffHost).expect(500);
  assert.doesNotMatch(page.text, /SYNTHETIC_DATABASE_FAILURE|FROM vehicle|PRIVATE_CUSTOMER_NAME/);
});

test('US-BK-09 / BR-45: the page defaults its date field to the database-local day', async () => {
  const { rows } = await pool.query(
    "SELECT to_char(now() AT TIME ZONE 'Europe/London', 'YYYY-MM-DD') AS day",
  );
  const page = await (await signedIn()).get('/jobs').set('Host', staffHost).expect(200);
  assert.match(page.text, new RegExp(`value="${rows[0].day}"`));
  assert.match(page.text, /type="date"/);
  assert.match(page.text, /href="\/jobs">My jobs/);
});

test('US-BK-09 [Sec]: invalid query strings return escaped field errors instead of a job list', async () => {
  const agent = await signedIn();
  for (const query of [
    'day=2099-02-30',
    'day=0000-01-01',
    'day=2099-01-05&day=2099-01-06',
    'day=2099-01-05&status=CONFIRMED&status=COMPLETED',
    'day=%22%3E%3Cscript%3Ebad()%3C%2Fscript%3E',
    'status=NOT_A_STATUS',
  ]) {
    const page = await agent.get(`/jobs?${query}`).set('Host', staffHost).expect(400);
    assert.match(page.text, /There is a problem/);
    assert.match(page.text, /aria-invalid="true"/);
    assert.doesNotMatch(page.text, /<script>|Your assigned jobs/);
  }
});
