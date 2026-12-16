/**
 * Public interface of the garage module (Pair 3, T-24.1 / #59). Other modules import only from here.
 * Days are YYYY-MM-DD text. Times are ISO 8601 text with an offset. Money is whole pence.
 * Reads take an optional { db }: pass a transaction client to read inside that transaction.
 * Database errors are passed on to the caller, never turned into an empty result.
 *
 * listActiveServices({ db })                   [{ id, name, description, durationMinutes, pricePence }]
 * getSettings({ db })                          { timeZone, operatingDays, openingTime, closingTime,
 *                                                horizonDays, depositPercent, selfCancelMinutes,
 *                                                maxActiveBookings, maxCheckoutHolds, noShowGraceMinutes }
 * listActiveBays({ db })                       [{ bayNumber }], lowest number first (BR-10)
 * listClosedDays(fromDay, toDay, { db })       [{ day, closureReason }], both days included (BR-01)
 * listUnavailability(startAt, endAt, { db })   [{ technicianId, startAt, endAt }] overlapping (BR-03)
 * lockDays(dates, { db })                      Locks the days until the caller's transaction ends (BR-12).
 *                                              Call it first, then read availability with the same db.
 */
export {
  listActiveServices,
  getSettings,
  listActiveBays,
  listClosedDays,
  listUnavailability,
  lockDays,
} from './service.js';
