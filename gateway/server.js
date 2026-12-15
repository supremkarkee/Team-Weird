// Mock payment gateway (T-20, ERD §5). See README.md for the contract.
import { createGateway } from './src/gateway.js';

const required = ['GATEWAY_SECRET', 'APP_BASE_URL', 'STAFF_BASE_URL'];
const missing = required.filter((name) => !process.env[name]);
if (missing.length > 0) {
  console.error(`Gateway missing environment variables: ${missing.join(', ')}`);
  process.exit(1);
}

const port = Number(process.env.GATEWAY_PORT ?? 4000);
const publicUrl = process.env.GATEWAY_PUBLIC_URL ?? `http://pay.localhost:${port}`;

const server = createGateway({
  secret: process.env.GATEWAY_SECRET,
  publicUrl,
  // The browser may only be sent back to the two portals.
  allowedReturnOrigins: [process.env.APP_BASE_URL, process.env.STAFF_BASE_URL],
  slowMs: Number(process.env.GATEWAY_SLOW_MS ?? 15_000),
  log: (line) => console.log(line),
});

server.listen(port, '0.0.0.0', () => {
  console.log(`Mock gateway listening on port ${port}; card pages at ${publicUrl}`);
});
