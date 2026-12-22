// T-96: read-only money lists for other pairs' screens (US-GAD-02; W-28, W-31, W-37,
// W-42), behind payments/index.js, which imports this file on first use. Each checks the
// caller's role itself (MS-BK-09, AD-06). None returns a card token (US-GAD-02 AC3,
// BR-22), a customer's name or contact details.
import { ForbiddenError, ValidationError } from '../../shared/errors.js';

import * as repo from './repository.js';

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function requireRole(actor, roles) {
  if (!roles.includes(actor?.role) || typeof actor.id !== 'string') {
    throw new ForbiddenError('wrong_role');
  }
}

async function pool(db) {
  return db ?? (await import('../../shared/db.js')).pool;
}

/**
 * US-GAD-02 AC1 (W-37), US-STF-06 AC1 (W-42): every transaction, newest first, a page at a
 * time. Garage admin and tech admin.
 * @param {{ limit?: number, offset?: number }} [page] limit 1–200 (default 50), offset 0 up
 * @param {{ id: string, role: string }} actor req.user
 * @param {{ db?: object }} [options]
 * @throws {ForbiddenError} another role (403)
 * @throws {ValidationError} limit or offset out of range (400)
 */
export async function listTransactions(page = {}, actor, { db } = {}) {
  requireRole(actor, ['GARAGE_ADMIN', 'TECH_ADMIN']);
  const limit = page?.limit ?? 50;
  const offset = page?.offset ?? 0;
  if (!Number.isInteger(limit) || limit < 1 || limit > 200) {
    throw new ValidationError({ limit: 'Show between 1 and 200 transactions.' });
  }
  if (!Number.isInteger(offset) || offset < 0) {
    throw new ValidationError({ offset: 'Start from 0 or later.' });
  }
  return repo.listTransactions(limit, offset, await pool(db));
}

/**
 * W-31: a booking's invoices and credit notes, oldest first; [] for a booking with none
 * or no such booking. Garage admin only.
 * @param {string} bookingId
 * @param {{ id: string, role: string }} actor req.user
 * @param {{ db?: object }} [options]
 * @throws {ForbiddenError} another role (403)
 */
export async function listInvoicesForBooking(bookingId, actor, { db } = {}) {
  requireRole(actor, ['GARAGE_ADMIN']);
  if (typeof bookingId !== 'string' || !UUID.test(bookingId)) return [];
  return repo.listInvoicesForBooking(bookingId, await pool(db));
}

/**
 * US-GAD-02 AC2 (W-37, W-28), F/C-4.1: bookings whose balance is OUTSTANDING, soonest start
 * first, each with its last failed balance charge. Garage admin only.
 * @param {{ id: string, role: string }} actor req.user
 * @param {{ db?: object }} [options]
 * @throws {ForbiddenError} another role (403)
 */
export async function listOutstandingBalances(actor, { db } = {}) {
  requireRole(actor, ['GARAGE_ADMIN']);
  return repo.listOutstandingBalances(await pool(db));
}

/**
 * US-GAD-02 AC2 (W-37, W-28), BR-28, F/C-8: FAILED refunds still to be completed outside
 * the system, oldest first. One that an external refund replaces is gone (ERD G-3).
 * Garage admin only.
 * @param {{ id: string, role: string }} actor req.user
 * @param {{ db?: object }} [options]
 * @throws {ForbiddenError} another role (403)
 */
export async function listFailedRefunds(actor, { db } = {}) {
  requireRole(actor, ['GARAGE_ADMIN']);
  return repo.listFailedRefunds(await pool(db));
}
