/**
 * Public interface of the garage module (Pair 3, T-24.1 / #59). Other modules import only from here.
 * Days are YYYY-MM-DD text. Times are ISO 8601 text with an offset. Money is whole pence.
 * Reads take an optional { db }: pass a transaction client to read inside that transaction.
 * Database errors are passed on to the caller, never turned into an empty result.
 *
 * listActiveServices({ db })                   [{ id, name, description, durationMinutes, pricePence }]
 *
 * getSettings({ db })                          { timeZone, operatingWeekdays, openingTime, closingTime,
 *                                                horizonDays, depositPercent, selfCancelMinutes,
 *                                                maxActiveBookings, maxCheckoutHolds, noShowGraceMinutes,
 *                                                contactPhone, contactEmail, contactAddress }
 *                                              Contact details are null until set on W-36 (US-PUB-01, BR-25).
 *
 * listActiveBays({ db })                       [{ bayNumber }], lowest number first (BR-10)
 * listClosedDays(fromDay, toDay, { db })       [{ day, closureReason }], both days included (BR-01)
 * listUnavailability(startAt, endAt, { db })   [{ technicianId, startAt, endAt }] overlapping (BR-03)
 * lockDays(dates, { db })                      Locks the days until the caller's transaction ends (BR-12).
 *                                              Call it first, then read availability with the same db.
 * lockBays(bayNumbers, { db })                 Same, for bays. Call it after lockDays (BR-12). Retired bays
 *                                              are locked too; an unknown bay throws NotFoundError.
 *
 * operatingWeekdays is a list of ISO weekdays, 1 = Monday: [1, 2, 3, 4, 5]. It is stored in
 * garage_config.operating_days as days and ranges in week order, such as MON-FRI or MON,WED-FRI.
 */
export {
  listActiveServices,
  getSettings,
  listActiveBays,
  listClosedDays,
  listUnavailability,
  lockDays,
  lockBays,
} from './service.js';

// US-BK-17: Expose the garage settings router to the main application.
export { router } from './routes.js';
