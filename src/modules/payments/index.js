/**
 * Public payment interfaces. Gateway and token-crypto helpers stay internal.
 * T-41: the deposit (US-BK-03, F/C-1) and the deposit refund (F/C-2.1, F/C-2.2). The T-22.1 account-deletion contract remains a stub.
 * Importing this module loads no configuration: the service is imported on first use.
 * `deps` ({ gateway, tokenCrypto }) is for tests only; the app leaves it out.
 */

const service = () => import('./service.js');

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
 * Purge a customer's stored payment tokens (US-ACC-03 AC2, ERD Sections 2/5).
 * Accounts must first authorise the customer, reauthenticate and check BR-41
 * blockers in its serialised deletion transaction. Use that same transaction
 * here. The future implementation clears gateway_payment_token_encrypted on
 * the customer's DEPOSIT transactions via their bookings; it preserves booking,
 * transaction and invoice history and never returns/logs tokens (BR-29).
 * Repeating a purge after tokens are already cleared is a no-op when implemented.
 * This is local token removal, not a gateway call (BR-18).
 *
 * Stub always rejects with ERR_NOT_IMPLEMENTED. Accounts must propagate the
 * error and roll back, never report successful deletion while tokens remain.
 * @param {string} customerId Customer user UUID, resolved from the trusted session.
 * @param {object} options Existing account-deletion transaction.
 * @param {Pick<import('pg').PoolClient, 'query'>} options.db Client from shared withTransaction().
 * @returns {Promise<void>} Resolves only when local tokens have been cleared.
 */
export async function purgeTokensForCustomer(customerId, { db }) {
  void customerId;
  void db;
  throw Object.assign(new Error('payments.purgeTokensForCustomer is not implemented (T-22.1).'), {
    code: 'ERR_NOT_IMPLEMENTED',
  });
}
