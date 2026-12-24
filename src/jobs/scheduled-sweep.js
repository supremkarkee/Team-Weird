import { runScheduledSweep } from '../modules/bookings/index.js';

function reportFailure() {
  // NFR-SEC-13: never print raw database errors, query values or customer data.
  console.error('Scheduled booking sweep failed; another attempt will run on the next tick.');
}

/**
 * F/C-6.1: one tick every minute, with no overlapping runs in this process.
 * A rejected tick is reported and does not stop future ticks. Database locks
 * and guarded updates protect multiple app processes too. Importing does not start it.
 * @param {{sweep?: Function, onError?: Function, schedule?: Function, cancel?: Function}}
 *   [options] Timer and service injection for tests; server uses the defaults.
 * @returns {{stop: () => void}} Stop new ticks; an active transaction is allowed to finish.
 */
export function startScheduledSweep({
  sweep = runScheduledSweep,
  onError = reportFailure,
  schedule = setInterval,
  cancel = clearInterval,
} = {}) {
  let running = false;
  let stopped = false;
  async function tick() {
    if (stopped || running) return;
    running = true;
    try {
      await sweep();
    } catch (error) {
      try {
        onError(error);
      } catch {
        reportFailure();
      }
    } finally {
      running = false;
    }
  }
  const timer = schedule(tick, 60_000);
  timer.unref?.();
  return {
    stop() {
      if (stopped) return;
      stopped = true;
      cancel(timer);
    },
  };
}
