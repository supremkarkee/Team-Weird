// Checks inputs before the repository runs any SQL (CONTRIBUTING 3).
import { z } from 'zod';
import { isInTransaction } from '../../shared/transaction-context.js';
import * as repo from './repository.js';

const isDay = (value) => z.iso.date().safeParse(value).success;
const isInstant = (value) => z.iso.datetime({ offset: true }).safeParse(value).success;

export async function listActiveServices({ db } = {}) {
  return repo.listActiveServices(db);
}

export async function getSettings({ db } = {}) {
  const settings = await repo.findSettings(db);
  if (!settings) throw new Error('The garage_config row is missing. Run the seed.');
  return settings;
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
