import { reconcilePayments } from '../modules/bookings/index.js';
import { startScheduledSweep } from './scheduled-sweep.js';

function reportFailure() {
  // NFR-SEC-13: never print raw database errors, query values or customer data.
  console.error('Payment reconciliation failed; another attempt will run on the next tick.');
}

/**
 * T-66, F/C-8: every minute, on the sweep's own timer code (no overlapping runs; a failed run
 * does not stop the next).
 * @param {object} [options] see startScheduledSweep
 * @returns {{ stop: () => void }}
 */
export function startReconciliation(options) {
  return startScheduledSweep({ sweep: reconcilePayments, onError: reportFailure, ...options });
}
