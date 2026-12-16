// Checks inputs before the repository runs any SQL (CONTRIBUTING 3).
import { z } from 'zod';
import { NotFoundError } from '../../shared/errors.js';
import { isInTransaction } from '../../shared/transaction-context.js';
import * as repo from './repository.js';

const isDay = (value) => z.iso.date().safeParse(value).success;
const isInstant = (value) => z.iso.datetime({ offset: true }).safeParse(value).success;

const WEEKDAYS = ['MON', 'TUE', 'WED', 'THU', 'FRI', 'SAT', 'SUN'];

/**
 * Turn the stored operating days (CFG-02) into ISO weekday numbers, 1 = Monday.
 * Accepts days and ranges in week order: 'MON-FRI' or 'MON,WED-FRI'. Anything else throws.
 * @param {string} text
 * @returns {number[]}
 */
function parseOperatingDays(text) {
  const days = text.split(',').flatMap((part) => {
    const [first, last = first, ...extra] = part.split('-').map((d) => WEEKDAYS.indexOf(d) + 1);
    if (extra.length > 0 || first < 1 || last < first) return [NaN];
    return Array.from({ length: last - first + 1 }, (_, i) => first + i);
  });
  // Each day must come after the one before it, so repeats are refused too.
  if (!days.every((day, i) => day > (days[i - 1] ?? 0))) {
    throw new Error(`garage_config.operating_days cannot be read: ${JSON.stringify(text)}`);
  }
  return days;
}

export async function listActiveServices({ db } = {}) {
  return repo.listActiveServices(db);
}

export async function getSettings({ db } = {}) {
  const row = await repo.findSettings(db);
  if (!row) throw new Error('The garage_config row is missing. Run the seed.');
  const { operatingDays, ...settings } = row;
  return { ...settings, operatingWeekdays: parseOperatingDays(operatingDays) };
}

export async function listActiveBays({ db } = {}) {
  return repo.listActiveBays(db);
}

export async function listClosedDays(fromDay, toDay, { db } = {}) {
  if (!isDay(fromDay) || !isDay(toDay) || fromDay > toDay) {
    throw new TypeError('fromDay and toDay must be YYYY-MM-DD dates in order');
  }
  return repo.listClosedDays(fromDay, toDay, db);
}

export async function listUnavailability(startAt, endAt, { db } = {}) {
  if (!isInstant(startAt) || !isInstant(endAt) || new Date(startAt) >= new Date(endAt)) {
    throw new TypeError('startAt and endAt must be ISO 8601 times with an offset, in order');
  }
  return repo.listUnavailability(startAt, endAt, db);
}

/** BR-12: the caller's transaction holds the locks until it commits or rolls back. */
export async function lockDays(dates, { db } = {}) {
  if (!Array.isArray(dates) || dates.length === 0 || !dates.every(isDay)) {
    throw new TypeError('dates must be a non-empty list of YYYY-MM-DD dates');
  }
  // Outside a transaction the locks would be released at once and protect nothing.
  if (!db || !isInTransaction()) {
    throw new TypeError('lockDays needs the client from withTransaction()');
  }
  const days = [...new Set(dates)].sort(); // no duplicates, earliest first
  await repo.lockDays(days, db);
}

/** BR-12: call after lockDays. Locks the bays until the caller's transaction ends. */
export async function lockBays(bayNumbers, { db } = {}) {
  if (
    !Array.isArray(bayNumbers) ||
    bayNumbers.length === 0 ||
    !bayNumbers.every((n) => Number.isInteger(n) && n > 0)
  ) {
    throw new TypeError('bayNumbers must be a non-empty list of positive whole numbers');
  }
  if (!db || !isInTransaction()) {
    throw new TypeError('lockBays needs the client from withTransaction()');
  }
  const wanted = [...new Set(bayNumbers)].sort((a, b) => a - b); // no duplicates, lowest first
  const locked = await repo.lockBays(wanted, db);
  // A row that does not exist cannot be locked, so going on would protect nothing.
  if (locked.length !== wanted.length) throw new NotFoundError('Bay not found');
}
