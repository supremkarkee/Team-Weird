// T-72.4: W-42 Payments monitor (US-STF-06, AD-06, EC-51). The tech admin sees transactions
// and whether the gateway is reachable. Monitor only: no money actions (AC3), and the
// gateway's address and keys stay in configuration (AC2). Everything comes from two payments
// functions: listTransactions and gatewayStatus. Nothing here writes payment SQL or calls
// the gateway itself.
import * as garage from '../garage/index.js';
import * as payments from '../payments/index.js';
import { ForbiddenError, ValidationError } from '../../shared/errors.js';
import { formatPence } from '../../shared/money.js';
import { validate } from '../../shared/validate.js';
import { databaseNow } from './payments-monitor-repository.js';
import { MAX_PAGE, paymentsMonitorSchema } from './payments-monitor-validation.js';

/** EC-51: newest first, 50 transactions to a page. */
export const PAGE_SIZE = 50;

const HOME = '/payments-monitor';
const NONE = '—';

// PAYMENT_TRANSACTION.type and .status (ERD §5), in words
const TYPE_LABELS = Object.freeze({
  DEPOSIT: 'Deposit',
  BALANCE: 'Balance',
  MANUAL_SETTLEMENT: 'Manual settlement',
  DEPOSIT_REFUND: 'Deposit refund',
  SERVICE_REFUND: 'Service refund',
});
const STATUS_LABELS = Object.freeze({
  PENDING: 'Pending',
  SUCCEEDED: 'Succeeded',
  FAILED: 'Failed',
});

/** Times in the garage time zone (CFG-01), for example 01/12/2026, 10:00. */
function garageClock(timeZone, withSeconds) {
  const format = new Intl.DateTimeFormat('en-GB', {
    timeZone,
    ...(withSeconds ? {} : { year: 'numeric', month: '2-digit', day: '2-digit' }),
    hour: '2-digit',
    minute: '2-digit',
    ...(withSeconds ? { second: '2-digit' } : {}),
    hourCycle: 'h23',
  });
  return (value) => format.format(new Date(value));
}

// EC-51: only the fields W-42 shows reach the template, never the booking ID or invoice.
// No gateway reference (pending, some failed, manual settlements, external refunds) is a dash.
const toRow = (dateTime) => (transaction) => ({
  created: dateTime(transaction.createdAt),
  type: TYPE_LABELS[transaction.type] ?? transaction.type,
  status: STATUS_LABELS[transaction.status] ?? transaction.status,
  amount: formatPence(transaction.amountPence),
  reference: transaction.gatewayTxRef ?? NONE,
  error: transaction.lastErrorCode ?? NONE,
});

const pageLink = (page) => (page > 1 ? `${HOME}?page=${page}` : HOME);

/**
 * The page an Older link goes to, or null. Never past MAX_PAGE, which the schema would
 * refuse (a 400), even when payments says there is more.
 * @param {number} page the page being shown
 * @param {boolean} hasMore from payments.listTransactions
 */
export const olderPage = (page, hasMore) => (hasMore && page < MAX_PAGE ? page + 1 : null);

/**
 * US-STF-06: the W-42 page.
 *
 * @param {Record<string, unknown>} query req.query
 * @param {{ id: string, role: string }} actor req.user
 * @param {{ db?: object, paymentDeps?: object }} [options] paymentDeps: tests only, a fake
 *   gateway, as for the other payment routes
 */
export async function viewPaymentsMonitor(query, actor, { db, paymentDeps } = {}) {
  // NFR-SEC-01: app.js guards the route too; payments checks the role a third time
  if (!actor?.id || actor.role !== 'TECH_ADMIN') throw new ForbiddenError('wrong_role');

  let page;
  try {
    ({ page = 1 } = validate(paymentsMonitorSchema, query));
  } catch (error) {
    if (!(error instanceof ValidationError)) throw error;
    return { errors: error.fields };
  }

  // Side by side, so the page never waits for one and then the other. gatewayStatus waits
  // at most five seconds, and a gateway that is down still lets the transactions show.
  const [{ timeZone }, { transactions, hasMore }, { reachable }] = await Promise.all([
    garage.getSettings({ db }),
    payments.listTransactions({ limit: PAGE_SIZE, offset: (page - 1) * PAGE_SIZE }, actor, {
      db,
    }),
    payments.gatewayStatus(actor, { deps: paymentDeps }),
  ]);
  const checkedAt = await databaseNow(db);

  return {
    timeZone,
    gateway: { reachable, checkedAt: garageClock(timeZone, true)(checkedAt) },
    rows: transactions.map(toRow(garageClock(timeZone, false))),
    page,
    newerLink: page > 1 ? pageLink(page - 1) : null,
    olderLink: olderPage(page, hasMore) && pageLink(olderPage(page, hasMore)),
  };
}
