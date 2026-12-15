// BR-18: track transactions in this async call chain, not across all requests.
import { AsyncLocalStorage } from 'node:async_hooks';

const transactions = new AsyncLocalStorage();

/**
 * Internal wrapper used by shared withTransaction(), including commit/rollback.
 * Mark closed scopes inactive so detached callbacks cannot retain a stale flag.
 * @template T
 * @param {() => Promise<T>} fn Transaction lifecycle.
 * @returns {Promise<T>}
 */
export async function runInTransaction(fn) {
  const scope = { active: true, parent: transactions.getStore() };
  try {
    return await transactions.run(scope, fn);
  } finally {
    scope.active = false;
  }
}

/** @returns {boolean} Whether this call chain has an open shared transaction. */
export function isInTransaction() {
  for (let scope = transactions.getStore(); scope; scope = scope.parent) {
    if (scope.active) return true;
  }
  return false;
}
