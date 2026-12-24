import { ForbiddenError } from '../../shared/errors.js';
import { validate } from '../../shared/validate.js';
import * as garage from '../garage/index.js';
import * as vehicles from '../vehicles/index.js';
import * as repo from './technician-repository.js';
import {
  technicianActorSchema,
  technicianJobFiltersSchema,
  technicianJobIdSchema,
} from './technician-validation.js';

function requireTechnician(actor) {
  if (!technicianActorSchema.safeParse(actor).success) throw new ForbiddenError('wrong_role');
}

async function displayJob(record, timeZone, db) {
  // US-BK-09 AC3: only call the vehicle interface after the assignment-scoped read.
  const vehicle = record.vehicleId
    ? await vehicles.getForStaff(record.vehicleId, { db })
    : undefined;
  const time = new Intl.DateTimeFormat('en-GB', {
    timeZone,
    hour: '2-digit',
    minute: '2-digit',
    hourCycle: 'h23',
  });
  // Explicit projection: do not forward a raw booking or the full vehicle record.
  return {
    id: record.id,
    day: record.day,
    startLabel: time.format(new Date(record.startAt)),
    endLabel: time.format(new Date(record.endAt)),
    bayNumber: record.bayNumber,
    serviceName: record.serviceName,
    registration: record.registration,
    status: record.status,
    statusLabel: record.status.toLowerCase().split('_').join(' '),
    fuelType: vehicle?.fuelType ?? null,
    vehicle: vehicle
      ? {
          make: vehicle.make,
          model: vehicle.model,
          manufactureYear: vehicle.manufactureYear,
          transmission: vehicle.transmission,
        }
      : null,
    // BR-46: an admin booking has no vehicle; its note supplies the vehicle/fuel information.
    adminNote: record.vehicleId ? null : record.adminNote,
  };
}

/**
 * US-BK-09 AC1/3 (W-26): only this technician's jobs, selected by date and optional status.
 * @param {object} query Browser filters; identity fields are ignored by validation.
 * @param {{id: string, role: string}} actor Trusted session identity.
 * @param {{db?: object}} [options] Shared pool or caller's connection.
 * @returns {Promise<{day: string, status?: string, timeZone: string, jobs: object[]}>} Safe view data.
 */
export async function listTechnicianJobs(query, actor, { db } = {}) {
  requireTechnician(actor);
  const filters = validate(technicianJobFiltersSchema, query ?? {});
  const { timeZone } = await garage.getSettings({ db });
  const day = filters.day ?? (await repo.currentJobDay(timeZone, db));
  const records = await repo.listAssignedJobs(actor.id, { day, status: filters.status }, db);
  const jobs = await Promise.all(records.map((record) => displayJob(record, timeZone, db)));
  return { day, status: filters.status, timeZone, jobs };
}

/**
 * US-BK-09 AC2/3: a fresh ownership check; reassigned, missing and malformed IDs all get 403.
 * @param {string} bookingId The job to read.
 * @param {{id: string, role: string}} actor Trusted session identity.
 * @param {{db?: object}} [options] Shared pool or caller's connection.
 * @returns {Promise<{job: object, timeZone: string}>} Assigned job, without payment/customer account data.
 */
export async function getTechnicianJob(bookingId, actor, { db } = {}) {
  requireTechnician(actor);
  if (!technicianJobIdSchema.safeParse(bookingId).success) throw new ForbiddenError('not_assigned');
  const record = await repo.findAssignedJob(bookingId, actor.id, db);
  if (!record) throw new ForbiddenError('not_assigned');
  const { timeZone } = await garage.getSettings({ db });
  return { job: await displayJob(record, timeZone, db), timeZone };
}
