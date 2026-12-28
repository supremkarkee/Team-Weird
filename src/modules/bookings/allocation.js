// T-40 (F/C-1 transaction 1): allocate a bay and a technician and insert the hold.
// Internal to bookings: startCheckout (T-39) calls it inside its transaction, after the
// account lock and the BR-07 and BR-08 checks.
//
// BR-12: the day's calendar_day row is locked first, so every booking for that date waits
// its turn; then the chosen bay's row. chooseBay (BR-10) and chooseTechnician (BR-11) are
// pure, so T-42 and T-94 can reuse them.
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
 * TR-01: lock the day, re-check the slot (BR-05), choose a bay (BR-10) and a technician
 * (BR-11), lock the bay, insert the hold.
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
 * @param {{ random?: () => number }} [options] BR-11's tie-break; seeded in tests
 * @returns {Promise<{ id: string, expiresAt: Date }>}
 * @throws {SlotTakenError} if no bay and technician are both free under the lock (BR-05)
 */
export async function allocateHold(db, input, { random = Math.random } = {}) {
  const { slot } = input;

  // BR-12: the day first. lockDays creates the row if it is missing (ERD §3).
  await garage.lockDays([slot.day], { db });

  const startIso = slot.startAt.toISOString();
  const endIso = slot.endAt.toISOString();
  const [closed, bays, technicians, bookings, unavailability, minutesByTechnician] =
    await Promise.all([
      garage.listClosedDays(slot.day, slot.day, { db }),
      garage.listActiveBays({ db }),
      staff.listActiveTechnicians({ db }),
      repo.activeBookingsBetween(slot.startAt, slot.endAt, db),
      garage.listUnavailability(startIso, endIso, { db }),
      repo.technicianMinutesOnDay(slot.day, db),
    ]);
  if (closed.length > 0) throw new SlotTakenError();

  // BR-05: a bay and a technician, both free for the whole slot.
  const bayNumber = chooseBay(
    bays.map((b) => b.bayNumber),
    bookings,
    slot,
  );
  const technicianId = chooseTechnician({
    technicianIds: technicians.map((t) => t.id),
    bookings,
    unavailability: unavailability.map(toDates),
    minutesByTechnician,
    slot,
    random,
  });
  if (bayNumber === undefined || technicianId === undefined) throw new SlotTakenError();

  // BR-12: then the bay. A bay retired before we got its lock is no longer free.
  await garage.lockBays([bayNumber], { db });
  const stillActive = await garage.listActiveBays({ db });
  if (!stillActive.some((b) => b.bayNumber === bayNumber)) throw new SlotTakenError();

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
      adminNote: input.adminNote,
      day: slot.day,
      startAt: slot.startAt,
      endAt: slot.endAt,
      bayNumber,
      technicianId,
    },
    input.holdSeconds,
    db,
  );
}

/**
 * BR-10: the lowest-numbered bay with no active booking overlapping the slot.
 *
 * @param {number[]} bayNumbers the active bays
 * @param {{ bayNumber: number, startAt: Date, endAt: Date }[]} bookings active bookings
 * @param {{ startAt: Date, endAt: Date }} slot
 * @returns {number | undefined} undefined if every bay is busy
 */
export function chooseBay(bayNumbers, bookings, slot) {
  return [...bayNumbers]
    .sort((a, b) => a - b)
    .find((n) => !bookings.some((x) => x.bayNumber === n && overlaps(x, slot)));
}

/**
 * BR-11, D-01: among the free technicians (BR-06), the one with the fewest booked minutes
 * on the slot's date; a tie goes to the random source. Ties are sorted by ID first, so one
 * random value always gives the same pick.
 *
 * Workload counts every active booking (BR-04), unexpired holds included, because a
 * hold already holds its technician (decision, 21 Dec 2026).
 *
 * @param {object} input
 * @param {string[]} input.technicianIds the active technicians
 * @param {{ technicianId: string, startAt: Date, endAt: Date }[]} input.bookings active bookings
 * @param {{ technicianId: string, startAt: Date, endAt: Date }[]} input.unavailability
 * @param {Map<string, number>} input.minutesByTechnician active minutes on the date; missing = 0
 * @param {{ startAt: Date, endAt: Date }} input.slot
 * @param {() => number} input.random a value in [0, 1), like Math.random
 * @returns {string | undefined} undefined if nobody is free
 */
export function chooseTechnician({
  technicianIds,
  bookings,
  unavailability,
  minutesByTechnician,
  slot,
  random,
}) {
  const free = technicianIds.filter(
    (id) =>
      !bookings.some((x) => x.technicianId === id && overlaps(x, slot)) &&
      !unavailability.some((u) => u.technicianId === id && overlaps(u, slot)),
  );
  if (free.length === 0) return undefined;

  const minutes = (id) => minutesByTechnician.get(id) ?? 0;
  const least = Math.min(...free.map(minutes));
  const tied = free.filter((id) => minutes(id) === least).sort();
  if (tied.length === 1) return tied[0];

  const r = random();
  if (!(r >= 0 && r < 1)) throw new RangeError('random() must return a number in [0, 1)');
  return tied[Math.floor(r * tied.length)];
}

/** An unavailability window with Date instants, keeping whose it is. */
function toDates(u) {
  return { technicianId: u.technicianId, startAt: new Date(u.startAt), endAt: new Date(u.endAt) };
}
