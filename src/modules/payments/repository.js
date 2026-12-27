// T-41: payment transactions and invoices (ERD §5). SQL only. Every function takes the
// caller's transaction client. Tokens are only ever written here, already encrypted, and
// never read back by these functions.

const COLUMNS = [
  'id',
  'booking_id',
  'type',
  'status',
  'amount_pence',
  'gateway_tx_ref',
  'refunds_transaction_id',
  'reason',
  'processed_by',
];
const TRANSACTION_COLUMNS = COLUMNS.map((c) => `t.${c}`).join(', ');
const RETURNING = COLUMNS.join(', ');

const toTransaction = (r) =>
  r && {
    id: r.id,
    bookingId: r.booking_id,
    type: r.type,
    status: r.status,
    amountPence: r.amount_pence,
    gatewayTxRef: r.gateway_tx_ref,
    refundsTransactionId: r.refunds_transaction_id,
    reason: r.reason,
    processedBy: r.processed_by,
  };

/**
 * US-ACC-03 AC2/3, ERD Section 5: only this customer's DEPOSIT tokens are purged.
 * No pool fallback or transaction management: the account service owns the client.
 * Do not read or RETURNING tokens; transaction/invoice records remain untouched.
 * @param {string} customerId Validated customer UUID.
 * @param {Pick<import('pg').PoolClient, 'query'>} db Caller's deletion transaction.
 * @returns {Promise<void>}
 */
export async function purgeCustomerTokens(customerId, db) {
  await db.query(
    `UPDATE payment_transaction AS t
     SET gateway_payment_token_encrypted = NULL
     FROM booking AS b
     WHERE b.id = t.booking_id AND b.customer_id = $1
       AND t.type = 'DEPOSIT'
       AND t.gateway_payment_token_encrypted IS NOT NULL`,
    [customerId],
  );
}

/**
 * BR-17, BR-18 step 1: a PENDING DEPOSIT row, once per booking. A second call for the same
 * booking (double-click, retry) finds the first row by its idempotency key instead.
 * @returns {Promise<{ transaction: object, created: boolean }>}
 */
export async function insertPendingDeposit(bookingId, amountPence, idempotencyKey, db) {
  const inserted = await db.query(
    `INSERT INTO payment_transaction (booking_id, type, status, amount_pence, idempotency_key)
     VALUES ($1, 'DEPOSIT', 'PENDING', $2, $3)
     ON CONFLICT (idempotency_key) DO NOTHING
     RETURNING ${RETURNING}`,
    [bookingId, amountPence, idempotencyKey],
  );
  if (inserted.rows[0]) return { transaction: toTransaction(inserted.rows[0]), created: true };
  const { rows } = await db.query(
    `SELECT ${TRANSACTION_COLUMNS} FROM payment_transaction t WHERE t.idempotency_key = $1`,
    [idempotencyKey],
  );
  return { transaction: toTransaction(rows[0]), created: false };
}

/** The booking's DEPOSIT row and its invoice number, if any. `lock` takes a row lock. */
export async function findDeposit(bookingId, db, { lock = false } = {}) {
  const { rows } = await db.query(
    `SELECT ${TRANSACTION_COLUMNS}, i.invoice_number
     FROM payment_transaction t
     LEFT JOIN invoice i ON i.transaction_id = t.id
     WHERE t.booking_id = $1 AND t.type = 'DEPOSIT'
     ${lock ? 'FOR UPDATE OF t' : ''}`,
    [bookingId],
  );
  const r = rows[0];
  return r && { ...toTransaction(r), invoiceNumber: r.invoice_number };
}

/** BR-18 step 3, BR-22: the charge went through; keep its reference and the encrypted token. */
export async function markDepositSucceeded(transactionId, chargeRef, tokenEncrypted, db) {
  const { rowCount } = await db.query(
    `UPDATE payment_transaction
     SET status = 'SUCCEEDED', gateway_tx_ref = $2, gateway_payment_token_encrypted = $3,
         completed_at = now()
     WHERE id = $1 AND type = 'DEPOSIT' AND status = 'PENDING'`,
    [transactionId, chargeRef, tokenEncrypted],
  );
  return rowCount === 1;
}

/** A PENDING transaction failed at the gateway (guarded). */
export async function markFailed(transactionId, errorCode, db) {
  const { rowCount } = await db.query(
    `UPDATE payment_transaction
     SET status = 'FAILED', last_error_code = $2, completed_at = now()
     WHERE id = $1 AND status = 'PENDING'`,
    [transactionId, errorCode],
  );
  return rowCount === 1;
}

/** A PENDING refund went through (guarded). */
export async function markRefundSucceeded(transactionId, refundRef, db) {
  const { rowCount } = await db.query(
    `UPDATE payment_transaction SET status = 'SUCCEEDED', gateway_tx_ref = $2, completed_at = now()
     WHERE id = $1 AND type IN ('DEPOSIT_REFUND', 'SERVICE_REFUND') AND status = 'PENDING'`,
    [transactionId, refundRef],
  );
  return rowCount === 1;
}

/**
 * ERD §5: one invoice or credit note per successful transaction, with the snapshots copied
 * in. Numbered INV-000001 or CN-000001 from the sequences (ERD §5 change log, 22 Dec 2026).
 * @param {'INVOICE' | 'CREDIT_NOTE'} documentType
 * @returns {Promise<{ id: string, invoiceNumber: string }>}
 */
export async function insertInvoice(documentType, transactionId, snapshot, db) {
  const { rows } = await db.query(
    `INSERT INTO invoice (invoice_number, document_type, transaction_id, booking_id,
       customer_name_snapshot, billing_address_snapshot, registration_snapshot,
       service_name_snapshot, amount_pence)
     SELECT CASE WHEN $1 = 'INVOICE'
                 THEN 'INV-' || lpad(nextval('invoice_number_seq')::text, 6, '0')
                 ELSE 'CN-' || lpad(nextval('credit_note_number_seq')::text, 6, '0') END,
            $1, t.id, t.booking_id, $3, $4, $5, $6, t.amount_pence
     FROM payment_transaction t WHERE t.id = $2
     RETURNING id, invoice_number`,
    [
      documentType,
      transactionId,
      snapshot.customerName,
      snapshot.billingAddress,
      snapshot.registration ?? null,
      snapshot.serviceName,
    ],
  );
  return { id: rows[0].id, invoiceNumber: rows[0].invoice_number };
}

/** The invoice a transaction was given: its snapshots, for a credit note that mirrors it. */
export async function findInvoiceForTransaction(transactionId, db) {
  const { rows } = await db.query(
    `SELECT customer_name_snapshot, billing_address_snapshot, registration_snapshot,
            service_name_snapshot
     FROM invoice WHERE transaction_id = $1`,
    [transactionId],
  );
  const r = rows[0];
  return (
    r && {
      customerName: r.customer_name_snapshot,
      billingAddress: r.billing_address_snapshot,
      registration: r.registration_snapshot,
      serviceName: r.service_name_snapshot,
    }
  );
}

/**
 * BR-17, BR-18 step 1 for a refund: a PENDING DEPOSIT_REFUND row pointing at the deposit
 * charge it refunds (ERD §5). Once per booking, like the deposit: the key is booking +
 * DEPOSIT_REFUND.
 * @returns {Promise<{ transaction: object, created: boolean }>}
 */
export async function insertPendingDepositRefund(
  { bookingId, depositTransactionId, amountPence, idempotencyKey, reason, processedBy },
  db,
) {
  const inserted = await db.query(
    `INSERT INTO payment_transaction (booking_id, type, status, amount_pence, idempotency_key,
       refunds_transaction_id, reason, processed_by)
     VALUES ($1, 'DEPOSIT_REFUND', 'PENDING', $2, $3, $4, $5, $6)
     ON CONFLICT (idempotency_key) DO NOTHING
     RETURNING ${RETURNING}`,
    [bookingId, amountPence, idempotencyKey, depositTransactionId, reason, processedBy ?? null],
  );
  if (inserted.rows[0]) return { transaction: toTransaction(inserted.rows[0]), created: true };
  const { rows } = await db.query(
    `SELECT ${TRANSACTION_COLUMNS} FROM payment_transaction t WHERE t.idempotency_key = $1`,
    [idempotencyKey],
  );
  return { transaction: toTransaction(rows[0]), created: false };
}

/**
 * W-17: the booking's deposit refund and its credit note number, if any. Once a refund made
 * outside the system replaces a FAILED one (F/C-8), the one that SUCCEEDED is the answer.
 */
export async function findDepositRefund(bookingId, db) {
  const { rows } = await db.query(
    `SELECT ${TRANSACTION_COLUMNS}, i.invoice_number
     FROM payment_transaction t
     LEFT JOIN invoice i ON i.transaction_id = t.id
     WHERE t.booking_id = $1 AND t.type = 'DEPOSIT_REFUND'
     ORDER BY (t.status = 'SUCCEEDED') DESC, t.created_at DESC
     LIMIT 1`,
    [bookingId],
  );
  const r = rows[0];
  return r && { ...toTransaction(r), creditNoteNumber: r.invoice_number };
}

/**
 * One transaction by ID, with the charge reference of the transaction it refunds, and the
 * sequence in its key if it has one (BR-17: booking + type + sequence).
 */
export async function findTransaction(transactionId, db) {
  const { rows } = await db.query(
    `SELECT ${TRANSACTION_COLUMNS}, o.gateway_tx_ref AS refunds_charge_ref,
            nullif(split_part(t.idempotency_key, ':', 3), '')::int AS key_sequence
     FROM payment_transaction t
     LEFT JOIN payment_transaction o ON o.id = t.refunds_transaction_id
     WHERE t.id = $1`,
    [transactionId],
  );
  const r = rows[0];
  return (
    r && { ...toTransaction(r), refundsChargeRef: r.refunds_charge_ref, sequence: r.key_sequence }
  );
}

// ---------------------------------------------------------------------------
// T-96: read-only money lists for other pairs' screens (US-GAD-02). None of these reads
// gateway_payment_token_encrypted. Times come back as ISO 8601 instants.

const iso = (d) => (d ? d.toISOString() : null);

/**
 * W-37, W-42: transactions, newest first, each with the invoice or credit note that
 * documents it. One row more than `limit` is read, to tell whether there are more.
 * @returns {Promise<{ transactions: object[], hasMore: boolean }>}
 */
export async function listTransactions(limit, offset, db) {
  const { rows } = await db.query(
    `SELECT t.id, t.booking_id, t.type, t.status, t.amount_pence, t.gateway_tx_ref,
            t.last_error_code, t.created_at, t.completed_at,
            i.id AS invoice_id, i.invoice_number, i.document_type
     FROM payment_transaction t
     LEFT JOIN invoice i ON i.transaction_id = t.id
     ORDER BY t.created_at DESC, t.id DESC
     LIMIT $1 OFFSET $2`,
    [limit + 1, offset],
  );
  return {
    transactions: rows.slice(0, limit).map((r) => ({
      id: r.id,
      bookingId: r.booking_id,
      type: r.type,
      status: r.status,
      amountPence: r.amount_pence,
      gatewayTxRef: r.gateway_tx_ref,
      lastErrorCode: r.last_error_code,
      createdAt: iso(r.created_at),
      completedAt: iso(r.completed_at),
      document: r.invoice_id
        ? { id: r.invoice_id, number: r.invoice_number, type: r.document_type }
        : null,
    })),
    hasMore: rows.length > limit,
  };
}

/**
 * W-37 queue, F/C-4.1: bookings whose balance is OUTSTANDING, soonest start first, with
 * the most recent failed balance charge. Booking columns are read, never changed.
 */
export async function listOutstandingBalances(db) {
  const { rows } = await db.query(
    `SELECT b.id AS booking_id, b.start_at, b.registration_snapshot, b.balance_pence,
            f.created_at AS failed_at, f.last_error_code
     FROM booking b
     LEFT JOIN LATERAL (
       SELECT t.created_at, t.last_error_code FROM payment_transaction t
       WHERE t.booking_id = b.id AND t.type = 'BALANCE' AND t.status = 'FAILED'
       ORDER BY t.created_at DESC, t.id DESC LIMIT 1
     ) f ON true
     WHERE b.balance_status = 'OUTSTANDING'
     ORDER BY b.start_at, b.id`,
  );
  return rows.map((r) => ({
    bookingId: r.booking_id,
    startAt: iso(r.start_at),
    registrationSnapshot: r.registration_snapshot,
    balancePence: r.balance_pence,
    failedAt: iso(r.failed_at),
    lastErrorCode: r.last_error_code,
  }));
}

/**
 * W-37 queue, BR-28, F/C-8: FAILED refunds that no refund completed outside the system
 * replaces yet (ERD G-3), oldest first.
 */
export async function listFailedRefunds(db) {
  const { rows } = await db.query(
    `SELECT t.id, t.booking_id, t.type, t.amount_pence, t.reason, t.last_error_code,
            t.created_at, b.start_at, b.registration_snapshot
     FROM payment_transaction t
     JOIN booking b ON b.id = t.booking_id
     WHERE t.type IN ('DEPOSIT_REFUND', 'SERVICE_REFUND') AND t.status = 'FAILED'
       AND NOT EXISTS (
         SELECT 1 FROM payment_transaction r WHERE r.replaces_transaction_id = t.id
       )
     ORDER BY t.created_at, t.id`,
  );
  return rows.map((r) => ({
    id: r.id,
    bookingId: r.booking_id,
    type: r.type,
    amountPence: r.amount_pence,
    reason: r.reason,
    lastErrorCode: r.last_error_code,
    createdAt: iso(r.created_at),
    startAt: iso(r.start_at),
    registrationSnapshot: r.registration_snapshot,
  }));
}

/** W-31: a booking's invoices and credit notes, in the order they were issued. */
export async function listInvoicesForBooking(bookingId, db) {
  const { rows } = await db.query(
    `SELECT i.id, i.invoice_number, i.document_type, i.amount_pence, i.issued_at,
            i.transaction_id, t.type AS transaction_type
     FROM invoice i
     JOIN payment_transaction t ON t.id = i.transaction_id
     WHERE i.booking_id = $1
     ORDER BY i.issued_at, i.invoice_number`,
    [bookingId],
  );
  return rows.map((r) => ({
    id: r.id,
    number: r.invoice_number,
    documentType: r.document_type,
    amountPence: r.amount_pence,
    issuedAt: iso(r.issued_at),
    transactionId: r.transaction_id,
    transactionType: r.transaction_type,
  }));
}

// ---------------------------------------------------------------------------
// T-55: one booking's money for the customer's own page (W-16, US-BK-08).

/**
 * What has been collected for a booking, on the card or outside the system, and what has gone
 * back. `refundPendingPence` is refunds not finished yet: PENDING, or FAILED with nothing
 * replacing them (BR-28, ERD G-3).
 * @returns {Promise<{ paidPence: number, refundedPence: number, refundPendingPence: number }>}
 */
export async function moneyTotals(bookingId, db) {
  const { rows } = await db.query(
    `SELECT
       coalesce(sum(t.amount_pence) FILTER (
         WHERE t.status = 'SUCCEEDED'
           AND t.type IN ('DEPOSIT', 'BALANCE', 'MANUAL_SETTLEMENT')), 0)::int AS paid,
       coalesce(sum(t.amount_pence) FILTER (
         WHERE t.status = 'SUCCEEDED'
           AND t.type IN ('DEPOSIT_REFUND', 'SERVICE_REFUND')), 0)::int AS refunded,
       coalesce(sum(t.amount_pence) FILTER (
         WHERE t.type IN ('DEPOSIT_REFUND', 'SERVICE_REFUND')
           AND (t.status = 'PENDING' OR (t.status = 'FAILED' AND NOT EXISTS (
             SELECT 1 FROM payment_transaction r WHERE r.replaces_transaction_id = t.id
           )))), 0)::int AS refund_pending
     FROM payment_transaction t
     WHERE t.booking_id = $1`,
    [bookingId],
  );
  return {
    paidPence: rows[0].paid,
    refundedPence: rows[0].refunded,
    refundPendingPence: rows[0].refund_pending,
  };
}

/**
 * US-BK-08 AC1: a booking's invoices and credit notes in full, in the order issued, from the
 * snapshots taken then (ERD §5).
 */
export async function documentsForBooking(bookingId, db) {
  const { rows } = await db.query(
    `SELECT i.invoice_number, i.document_type, i.amount_pence, i.issued_at,
            i.customer_name_snapshot, i.billing_address_snapshot, i.registration_snapshot,
            i.service_name_snapshot, t.type AS transaction_type
     FROM invoice i
     JOIN payment_transaction t ON t.id = i.transaction_id
     WHERE i.booking_id = $1
     ORDER BY i.issued_at, i.invoice_number`,
    [bookingId],
  );
  return rows.map((r) => ({
    number: r.invoice_number,
    documentType: r.document_type,
    transactionType: r.transaction_type,
    amountPence: r.amount_pence,
    issuedAt: iso(r.issued_at),
    customerName: r.customer_name_snapshot,
    billingAddress: r.billing_address_snapshot,
    registration: r.registration_snapshot,
    serviceName: r.service_name_snapshot,
  }));
}

// ---------------------------------------------------------------------------
// T-66: reconciliation (F/C-8).

/** CFG-16: gateway transactions PENDING for longer than `minutes`, oldest first (BR-45 clock). */
export async function listPendingLongerThan(minutes, db) {
  const { rows } = await db.query(
    `SELECT id, booking_id, type FROM payment_transaction
     WHERE status = 'PENDING' AND created_at < now() - make_interval(mins => $1::int)
     ORDER BY created_at, id`,
    [minutes],
  );
  return rows.map((t) => ({ transactionId: t.id, bookingId: t.booking_id, type: t.type }));
}
