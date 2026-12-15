/**
 * T-22.1 / #57: public payment contract needed by account deletion.
 * Stub only: no configuration, database connection or gateway work on import.
 */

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
