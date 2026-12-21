// T-40 (F/C-1 transaction 1): allocate a bay and a technician and insert the hold.
// Internal to bookings: startCheckout (T-39) calls it inside its transaction, after the
// account lock and the BR-07 and BR-08 checks.
//
// Placeholder until T-40: it keeps the agreed signature and the BR-12 lock order, and
// picks the lowest free bay (BR-10) and the first free technician. T-40 replaces the
// technician choice with BR-11 (least workload, injectable random tie-break) and adds
// the concurrent-booking tests.
import { ConflictError } from '../../shared/errors.js';
import * as garage from '../garage/index.js';
import * as staff from '../staff/index.js';

import { overlaps } from './availability.js';
import * as repo from './repository.js';

/** US-BK-02 AC2, BR-12: the slot was free on the page but not under the lock. */
export class SlotTakenError extends ConflictError {
  constructor() {
    super('slot_taken');
    this.name = 'SlotTakenError';
  }
}

/**
 * TR-01: lock the day, re-check the slot, choose a bay and a technician, insert the hold.
 *
 * @param {import('pg').PoolClient} db the caller's withTransaction() client
 * @param {object} input everything comes from the session or server lookups (BR-13)
 * @param {string} input.createdBy the booking account (req.user.id)
 * @param {string} input.customerId
 * @param {string} input.vehicleId
 * @param {string} input.registration BR-30 snapshot
 * @param {{ id: string, name: string, durationMinutes: number, pricePence: number }} input.service
 * @param {{ depositPence: number, balancePence: number }} input.money BR-19
 * @param {{ day: string, startAt: Date, endAt: Date }} input.slot a candidate slot (BR-01, BR-02)
 * @param {number} input.holdSeconds CFG-09
 * @returns {Promise<{ id: string, expiresAt: Date }>}
 * @throws {SlotTakenError} if no bay and technician are both free under the lock (BR-05)
 */
export async function allocateHold(db, input) {
  const { slot } = input;

  // BR-12: the day first. lockDays creates the row if it is missing (ERD §3).
  await garage.lockDays([slot.day], { db });

  const startIso = slot.startAt.toISOString();
  const endIso = slot.endAt.toISOString();
  const [closed, bays, technicians, bookings, unavailability] = await Promise.all([
    garage.listClosedDays(slot.day, slot.day, { db }),
    garage.listActiveBays({ db }),
    staff.listActiveTechnicians({ db }),
    repo.activeBookingsBetween(slot.startAt, slot.endAt, db),
    garage.listUnavailability(startIso, endIso, { db }),
  ]);
  if (closed.length > 0) throw new SlotTakenError();

  // BR-10: lowest-numbered free bay (listActiveBays is lowest first).
  const bay = bays.find(
    (b) => !bookings.some((x) => x.bayNumber === b.bayNumber && overlaps(x, slot)),
  );
  // BR-06: no conflicting booking and no unavailability. T-40: BR-11 choice.
  const technician = technicians.find(
    (t) =>
      !bookings.some((x) => x.technicianId === t.id && overlaps(x, slot)) &&
      !unavailability.some((u) => u.technicianId === t.id && overlaps(toDates(u), slot)),
  );
  if (!bay || !technician) throw new SlotTakenError();

  // BR-12: then the bay. A bay retired before we got its lock is no longer free.
  await garage.lockBays([bay.bayNumber], { db });
  const stillActive = await garage.listActiveBays({ db });
  if (!stillActive.some((b) => b.bayNumber === bay.bayNumber)) throw new SlotTakenError();

  return repo.insertHold(
    {
      customerId: input.customerId,
      vehicleId: input.vehicleId,
      createdBy: input.createdBy,
      serviceId: input.service.id,
      serviceName: input.service.name,
      durationMinutes: input.service.durationMinutes,
      pricePence: input.service.pricePence,
      depositPence: input.money.depositPence,
      balancePence: input.money.balancePence,
      registration: input.registration,
      day: slot.day,
      startAt: slot.startAt,
      endAt: slot.endAt,
      bayNumber: bay.bayNumber,
      technicianId: technician.id,
    },
    input.holdSeconds,
    db,
  );
}

function toDates(u) {
  return { startAt: new Date(u.startAt), endAt: new Date(u.endAt) };
}
