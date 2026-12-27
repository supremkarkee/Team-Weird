import { createApp } from './app.js';
import { config } from './config/index.js';
import { startReconciliation } from './jobs/reconciliation.js';
import { startScheduledSweep } from './jobs/scheduled-sweep.js';

// 0.0.0.0 inside the container; docker-compose.yml publishes it to 127.0.0.1 only.
const server = createApp().listen(config.port, '0.0.0.0', () => {
  console.log(`Customer portal: ${config.appBaseUrl.origin}`);
  console.log(`Staff portal:    ${config.staffBaseUrl.origin}`);
});

const jobs = [startScheduledSweep(), startReconciliation()];
server.once('close', () => jobs.forEach((job) => job.stop()));
