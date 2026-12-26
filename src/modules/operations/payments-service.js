import { z } from 'zod';
import { ForbiddenError, NotFoundError } from '../../shared/errors.js';
import { formatPence } from '../../shared/money.js';
import { validate } from '../../shared/validate.js';
import * as payments from '../payments/index.js';

const limit = 50;
const filters = z
  .object({
    page: z
      .string()
      .regex(/^[1-9]\d{0,7}$/)
      .transform(Number)
      .default(1),
    booking: z.uuid().optional(),
    document: z.uuid().optional(),
  })
  .refine(({ booking, document }) => Boolean(booking) === Boolean(document), {
    path: ['document'],
    message: 'Select a booking and document together.',
  });
const london = new Intl.DateTimeFormat('en-GB', {
  dateStyle: 'medium',
  timeStyle: 'short',
  timeZone: 'Europe/London',
});
const date = (value) => london.format(new Date(value));
const label = (value) => value[0] + value.slice(1).toLowerCase().replaceAll('_', ' ');

/** W-37: only project fields intended for staff display, never raw payment records. */
export async function getPayments(query, actor, db) {
  if (actor?.role !== 'GARAGE_ADMIN' || !actor.id) throw new ForbiddenError('wrong_role');
  const { page, booking, document } = validate(filters, query);
  let summary;
  if (document) {
    const invoices = await payments.listInvoicesForBooking(booking, actor, { db });
    const item = invoices.find((row) => row.id === document);
    if (!item) throw new NotFoundError();
    summary = {
      booking,
      number: item.number,
      type: label(item.documentType),
      issued: date(item.issuedAt),
      amount: formatPence(item.amountPence),
      purpose: label(item.transactionType),
    };
  }
  const [history, balances, refunds] = await Promise.all([
    payments.listTransactions({ limit, offset: (page - 1) * limit }, actor, { db }),
    payments.listOutstandingBalances(actor, { db }),
    payments.listFailedRefunds(actor, { db }),
  ]);
  return {
    summary,
    page,
    previous: page > 1 ? page - 1 : null,
    next: history.hasMore ? page + 1 : null,
    transactions: history.transactions.map((row) => ({
      booking: row.bookingId,
      type: label(row.type),
      status: label(row.status),
      amount: formatPence(row.amountPence),
      date: date(row.createdAt),
      document: row.document && {
        id: row.document.id,
        number: row.document.number,
        type: label(row.document.type),
      },
    })),
    balances: balances.map((row) => ({
      booking: row.bookingId,
      date: date(row.startAt),
      amount: formatPence(row.balancePence),
    })),
    refunds: refunds.map((row) => ({
      id: row.id,
      booking: row.bookingId,
      date: date(row.createdAt),
      type: label(row.type),
      amount: formatPence(row.amountPence),
    })),
  };
}
