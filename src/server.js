import { createApp } from './app.js';
import { config } from './config/index.js';
import { startReconciliation } from './jobs/reconciliation.js';
import { startScheduledSweep } from './jobs/scheduled-sweep.js';

// Listen on the container network; only Caddy publishes the portals to the host.
const server = createApp().listen(config.port, '0.0.0.0', () => {
  console.log(`Customer portal: ${config.appBaseUrl.origin}`);
  console.log(`Staff portal:    ${config.staffBaseUrl.origin}`);
});

const jobs = [startScheduledSweep(), startReconciliation()];
server.once('close', () => jobs.forEach((job) => job.stop()));
