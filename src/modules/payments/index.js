/**
 * Public payment interfaces. Gateway and token-crypto helpers stay internal.
 * T-41: the deposit (US-BK-03, F/C-1) and the deposit refund (F/C-2.1, F/C-2.2). T-96: read-only
 * money lists (US-GAD-02). Account deletion purges tokens under US-ACC-03.
 * Importing this module loads no configuration: the service is imported on first use.
 * `deps` ({ gateway, tokenCrypto }) is for tests only; the app leaves it out.
 */

const service = () => import('./service.js');

/**
 * T-57.3, F/C-4 (BR-17/18/38): create the balance row inside the caller's completion
 * transaction. Only a newly created row returns send({ deps }), to invoke after commit.
 * send is memoised: it never repeats a gateway attempt. Its result is UNKNOWN (leave
 * PENDING for F/C-8), or SUCCEEDED/FAILED with record(db), to run in the caller's next
 * transaction alongside the booking's balance change. Tokens never leave payments.
 * @param {{bookingId: string, amountPence: number, actor?: object, requestId?: string}} input Trusted values.
 * @param {{db: object}} options Caller's active withTransaction client.
 * @returns {Promise<{transactionId: string, status: string, send: Function|null}>}
 */
export async function startBalance(input, options) {
  return (await import('./balance-service.js')).startBalance(input, options);
}

/**
 * F/C-1 step 1 (BR-17, BR-18): the PENDING DEPOSIT row, inside the caller's checkout
 * transaction. Calling it again for the same booking returns the same row.
 * @param {{ bookingId: string, amountPence: number, actor?: object, requestId?: string }} input
 * @param {{ db: Pick<import('pg').PoolClient, 'query'> }} options from withTransaction()
 * @returns {Promise<{ transactionId: string, status: 'PENDING' | 'SUCCEEDED' | 'FAILED' }>}
 */
export async function startDeposit(input, options) {
  return (await service()).startDeposit(input, options);
}

/**
 * F/C-1 step 2, outside any transaction (BR-18): the gateway card page's URL. The same
 * booking always gets the same session, so asking twice is safe.
 * @param {{ bookingId: string, amountPence: number, returnUrl: string }} input
 * @param {{ deps?: object }} [options]
 * @returns {Promise<{ url: string }>} throws if the gateway cannot be reached
 */
export async function openDepositCheckout(input, options) {
  return (await service()).openDepositCheckout(input, options);
}

/**
 * F/C-1 step 3: what the gateway says about the browser's return. Outcome INVALID (bad
 * signature, someone else's session), UNKNOWN (gateway unreachable: leave it to F/C-8),
 * PENDING, SUCCEEDED (with `settle(db, { invoice })`) or FAILED (with `reason` and
 * `fail(db)`). The card token never leaves payments.
 * @param {{ bookingId: string, sessionId: string, status: string, timestamp: string,
 *   signature: string, actor?: object, requestId?: string }} input
 * @param {{ deps?: object }} [options]
 */
export async function readDepositReturn(input, options) {
  return (await service()).readDepositReturn(input, options);
}

/**
 * W-13, W-14: the booking's deposit status (NONE, PENDING, SUCCEEDED or FAILED) and its
 * invoice number, if issued.
 * @param {string} bookingId
 * @param {{ db?: Pick<import('pg').PoolClient, 'query'> }} [options]
 * @returns {Promise<{ status: string, invoiceNumber: string | null }>}
 */
export async function depositState(bookingId, options) {
  return (await service()).depositState(bookingId, options);
}

/**
 * F/C-2.1, F/C-2.2 step 1 (BR-17, BR-18): the PENDING DEPOSIT_REFUND row for `percent`
 * (default 100) of the paid deposit, inside the caller's cancel transaction. Asking again
 * returns the same row. Resolves null when there is no paid deposit to refund.
 * @param {{ bookingId: string, percent?: number, reason?: string, actor?: object,
 *   requestId?: string }} input
 * @param {{ db: Pick<import('pg').PoolClient, 'query'> }} options from withTransaction()
 * @returns {Promise<{ transactionId: string, status: string, amountPence: number } | null>}
 */
export async function startDepositRefund(input, options) {
  return (await service()).startDepositRefund(input, options);
}

/**
 * F/C-2.1, F/C-2.2 steps 2 and 3, after the cancel has committed, outside any transaction:
 * the gateway refund, then SUCCEEDED with a credit note, or FAILED for the admin queue
 * (BR-28). UNKNOWN leaves the row PENDING for F/C-8. Never throws for a gateway problem.
 * @param {{ transactionId: string, actor?: object, requestId?: string }} input
 * @param {{ deps?: object }} [options]
 * @returns {Promise<{ outcome: 'SUCCEEDED' | 'FAILED' | 'UNKNOWN', creditNoteNumber?: string }>}
 */
export async function sendDepositRefund(input, options) {
  return (await service()).sendDepositRefund(input, options);
}

/**
 * W-17 (T-53): the booking's deposit refund status (NONE, PENDING, SUCCEEDED or FAILED), its
 * amount, and its credit note number, if issued. The caller checks who may see the booking.
 * @param {string} bookingId
 * @param {{ db?: Pick<import('pg').PoolClient, 'query'> }} [options]
 * @returns {Promise<{ status: string, amountPence: number | null,
 *   creditNoteNumber: string | null }>}
 */
export async function depositRefundState(bookingId, options) {
  return (await service()).depositRefundState(bookingId, options);
}

/**
 * W-16 (T-55, US-BK-08): what a booking has been paid and refunded, and its invoices and
 * credit notes in full, with the name and address on them. Never the card token (BR-22).
 * The caller must first check that the booking is the customer's own (SEC1).
 * @param {string} bookingId
 * @param {{ db?: Pick<import('pg').PoolClient, 'query'> }} [options]
 * @returns {Promise<{ paidPence: number, refundedPence: number, refundPendingPence: number,
 *   documents: { number: string, documentType: 'INVOICE' | 'CREDIT_NOTE',
 *     transactionType: string, amountPence: number, issuedAt: string, customerName: string,
 *     billingAddress: string, registration: string | null, serviceName: string }[] }>}
 */
export async function bookingAccount(bookingId, options) {
  return (await service()).bookingAccount(bookingId, options);
}

const listings = () => import('./listings.js');

/**
 * T-96, US-GAD-02 AC1 (W-37), US-STF-06 AC1 (W-42): every payment transaction, newest
 * first, a page at a time. GARAGE_ADMIN or TECH_ADMIN. Never the card token (BR-22).
 * @param {{ limit?: number, offset?: number }} page limit 1–200 (default 50), offset ≥ 0
 * @param {{ id: string, role: string }} actor trusted identity from req.user
 * @param {{ db?: Pick<import('pg').PoolClient, 'query'> }} [options]
 * @returns {Promise<{ transactions: { id: string, bookingId: string, type: string,
 *   status: string, amountPence: number, gatewayTxRef: string | null,
 *   lastErrorCode: string | null, createdAt: string, completedAt: string | null,
 *   document: { id: string, number: string, type: 'INVOICE' | 'CREDIT_NOTE' } | null }[],
 *   hasMore: boolean }>}
 * @throws ForbiddenError (403) for another role; ValidationError (400) for a bad page
 */
export async function listTransactions(page, actor, options) {
  return (await listings()).listTransactions(page, actor, options);
}

/**
 * T-96, W-31: a booking's invoices and credit notes, in the order issued; [] when it has
 * none. GARAGE_ADMIN only.
 * @param {string} bookingId
 * @param {{ id: string, role: string }} actor trusted identity from req.user
 * @param {{ db?: Pick<import('pg').PoolClient, 'query'> }} [options]
 * @returns {Promise<{ id: string, number: string, documentType: 'INVOICE' | 'CREDIT_NOTE',
 *   amountPence: number, issuedAt: string, transactionId: string,
 *   transactionType: string }[]>}
 * @throws ForbiddenError (403) for another role
 */
export async function listInvoicesForBooking(bookingId, actor, options) {
  return (await listings()).listInvoicesForBooking(bookingId, actor, options);
}

/**
 * T-96, US-GAD-02 AC2 (W-37; W-28 counts them), F/C-4.1: bookings whose balance is
 * OUTSTANDING, soonest start first, with the last failed balance charge. GARAGE_ADMIN only.
 * @param {{ id: string, role: string }} actor trusted identity from req.user
 * @param {{ db?: Pick<import('pg').PoolClient, 'query'> }} [options]
 * @returns {Promise<{ bookingId: string, startAt: string, registrationSnapshot: string | null,
 *   balancePence: number, failedAt: string | null, lastErrorCode: string | null }[]>}
 * @throws ForbiddenError (403) for another role
 */
export async function listOutstandingBalances(actor, options) {
  return (await listings()).listOutstandingBalances(actor, options);
}

/**
 * T-96, US-GAD-02 AC2 (W-37; W-28 counts them), BR-28, F/C-8: FAILED refunds that no
 * refund completed outside the system replaces yet (ERD G-3), oldest first. GARAGE_ADMIN.
 * @param {{ id: string, role: string }} actor trusted identity from req.user
 * @param {{ db?: Pick<import('pg').PoolClient, 'query'> }} [options]
 * @returns {Promise<{ id: string, bookingId: string, type: 'DEPOSIT_REFUND' | 'SERVICE_REFUND',
 *   amountPence: number, reason: string | null, lastErrorCode: string | null,
 *   createdAt: string, startAt: string, registrationSnapshot: string | null }[]>}
 * @throws ForbiddenError (403) for another role
 */
export async function listFailedRefunds(actor, options) {
  return (await listings()).listFailedRefunds(actor, options);
}

/**
 * Purge a customer's stored payment tokens (US-ACC-03 AC2, ERD Sections 2/5).
 * Accounts must first authorise the customer, reauthenticate and check BR-41
 * blockers in its serialised deletion transaction. Use that same transaction
 * here. Clears gateway_payment_token_encrypted on
 * the customer's DEPOSIT transactions via their bookings; it preserves booking,
 * transaction and invoice history and never returns/logs tokens (BR-29).
 * Repeating a purge after tokens are already cleared is a no-op.
 * This is local token removal, not a gateway call (BR-18).
 *
 * Requires the caller's active shared transaction. Accounts must propagate errors
 * and roll back, never report successful deletion while tokens remain.
 * @param {string} customerId Customer user UUID, resolved from the trusted session.
 * @param {object} options Existing account-deletion transaction.
 * @param {Pick<import('pg').PoolClient, 'query'>} options.db Client from shared withTransaction().
 * @returns {Promise<void>} Resolves only when local tokens have been cleared.
 */
export async function purgeTokensForCustomer(customerId, { db }) {
  return (await service()).purgeTokensForCustomer(customerId, { db });
}
