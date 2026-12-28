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

// ---------------------------------------------------------------------------
// T-64: money actions for Pair 3's screens. Each checks the role itself and owns its
// transactions: never call one inside withTransaction() (BR-18).

const adminService = () => import('./admin-service.js');

/**
 * W-38 (US-BK-14, BR-27): what can still be refunded on a COMPLETED, NO_SHOW or UNRESOLVED
 * booking. A refund in progress, or failed and waiting in the queue, is `refundPendingPence`
 * and already counts against `refundablePence`. Money settled outside the gateway is left out.
 * Put `refundablePence` in the form and pass it back to refundGoodwill.
 * @param {string} bookingId
 * @param {{ id: string, role: string }} actor req.user, GARAGE_ADMIN
 * @param {{ db?: object }} [options]
 * @returns {Promise<{ collectedPence: number, refundedPence: number,
 *   refundPendingPence: number, refundablePence: number }>}
 * @throws ForbiddenError (403) another role; NotFoundError (404) no such booking;
 *   ConflictError (409) the booking's status does not allow it
 */
export async function goodwillAccount(bookingId, actor, options) {
  return (await adminService()).goodwillAccount(bookingId, actor, options);
}

/**
 * US-BK-14, F/C-2.3: a goodwill refund of `refundPercent` of everything the gateway collected,
 * back to the original card (MS-BK-08), split per charge, balance first (ERD G-1). The booking's
 * status never changes.
 *
 * `expectedRefundablePence` is the goodwillAccount figure the admin was looking at. It is only
 * compared, never used as an amount: if anything was refunded since, the answer is 409 and
 * nothing moves. This is what stops a double-click refunding twice (BR-17).
 *
 * outcome REFUNDED: every part went through. PENDING: at least one part failed (now in the
 * failed refunds queue) or is unknown (F/C-8 looks it up). Show "Refund pending"; never resend.
 * @param {string} bookingId
 * @param {{ refundPercent: number, reason: string, expectedRefundablePence: number }} input
 * @param {{ id: string, role: string }} actor req.user, GARAGE_ADMIN
 * @param {{ requestId?: string, deps?: object }} [options]
 * @returns {Promise<{ outcome: 'REFUNDED' | 'PENDING', amountPence: number, refunds:
 *   { amountPence: number, outcome: 'SUCCEEDED' | 'FAILED' | 'UNKNOWN',
 *     creditNoteNumber: string | null }[] }>}
 * @throws ForbiddenError (403) another role; ValidationError (400) no reason, not a whole
 *   1 to 100, or over the refundable amount; NotFoundError (404); ConflictError (409) wrong
 *   status, or refunded since the page was opened
 */
export async function refundGoodwill(bookingId, input, actor, options) {
  return (await adminService()).refundGoodwill(bookingId, input, actor, options);
}

/**
 * US-BK-15, F/C-4.1, BR-39: record an OUTSTANDING balance collected outside the system. It
 * saves the settlement with the reference and the admin, sets the balance to SETTLED and issues
 * the balance invoice, all in one transaction. The amount is always the booking's own balance.
 * @param {string} bookingId
 * @param {{ externalReference: string }} input 1 to 100 characters
 * @param {{ id: string, role: string }} actor req.user, GARAGE_ADMIN
 * @param {{ requestId?: string }} [options]
 * @returns {Promise<{ amountPence: number, invoiceNumber: string }>}
 * @throws ForbiddenError (403) another role; ValidationError (400) no reference;
 *   NotFoundError (404); ConflictError (409) nothing outstanding, or already settled
 */
export async function settleManually(bookingId, input, actor, options) {
  return (await adminService()).settleManually(bookingId, input, actor, options);
}

/**
 * F/C-8, BR-28, W-37: record that the garage made a FAILED refund outside the system. Takes the
 * `id` from listFailedRefunds. Saves a new SUCCEEDED refund that replaces the failed one (ERD
 * G-3), which then leaves the queue, and issues the credit note. The amount is always the failed
 * refund's own.
 * @param {string} transactionId the failed refund
 * @param {{ externalReference: string }} input 1 to 100 characters
 * @param {{ id: string, role: string }} actor req.user, GARAGE_ADMIN
 * @param {{ requestId?: string }} [options]
 * @returns {Promise<{ amountPence: number, creditNoteNumber: string | null }>} no credit note for a
 *   late payment that was refunded, because it never had an invoice (EC-41)
 * @throws ForbiddenError (403) another role; ValidationError (400) no reference;
 *   NotFoundError (404) no such refund; ConflictError (409) it did not fail, or was already replaced
 */
export async function recordExternalRefund(transactionId, input, actor, options) {
  return (await adminService()).recordExternalRefund(transactionId, input, actor, options);
}

/**
 * US-STF-06 AC1, W-42: can the payment gateway be reached right now? Waits at most five
 * seconds. The answer never includes the gateway's address or keys (US-STF-06 AC2).
 * @param {{ id: string, role: string }} actor req.user, TECH_ADMIN
 * @param {{ deps?: object }} [options]
 * @returns {Promise<{ reachable: boolean }>}
 * @throws ForbiddenError (403) another role
 */
export async function gatewayStatus(actor, options) {
  return (await adminService()).gatewayStatus(actor, options);
}

// ---------------------------------------------------------------------------
// T-66: reconciliation (F/C-8). For bookings.reconcilePayments only; there is no user.

/**
 * CFG-16: transactions PENDING for longer than RECONCILE_AFTER_MINUTES, oldest first.
 * @returns {Promise<{ transactionId: string, bookingId: string, type: string }[]>}
 */
export async function listUnresolvedPayments() {
  return (await import('./reconcile-service.js')).listUnresolvedPayments();
}

/**
 * Ask the gateway what happened to one PENDING transaction, by its idempotency key. A lookup,
 * never a new attempt (BR-17). Call it outside any transaction (BR-18).
 * - DEPOSIT: SUCCEEDED carries settle(db, { invoice }), FAILED carries fail(db), as
 *   readDepositReturn does. PENDING: the card page is still open.
 * - BALANCE: SUCCEEDED and FAILED carry record(db), as startBalance's send does.
 * - Refunds change no booking, so the answer is recorded here. A FAILED one joins the queue.
 * A request the gateway never received is FAILED. UNREACHABLE and UNKNOWN: nothing changes.
 * @param {{ transactionId: string }} input
 * @param {{ deps?: object }} [options]
 * @returns {Promise<{ outcome: 'SUCCEEDED' | 'FAILED' | 'PENDING' | 'UNKNOWN' | 'UNREACHABLE',
 *   reason?: string, settle?: Function, fail?: Function, record?: Function }>}
 */
export async function lookUpPayment(input, options) {
  return (await import('./reconcile-service.js')).lookUpPayment(input, options);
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
