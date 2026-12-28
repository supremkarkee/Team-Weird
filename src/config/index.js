// Reads configuration from environment variables once, at start-up.
// Secrets never live in code (NFR-SEC-11). Missing values stop the app immediately.
import { isIP } from 'node:net';

const required = ['APP_BASE_URL', 'STAFF_BASE_URL', 'DATABASE_URL', 'SESSION_SECRET'];
const missing = required.filter((name) => !process.env[name]);
if (missing.length > 0) {
  throw new Error(
    `Missing environment variables: ${missing.join(', ')}. Copy .env.example to .env.`,
  );
}

// CFG-09 and CFG-10 (ERD §3: engineering timings stay in application config). Whole seconds.
// The browser timer must end before the server hold, so a payment sent at 0:00 still lands.
function wholeNumber(name, fallback, unit = 'seconds') {
  const raw = process.env[name];
  if (raw === undefined || raw === '') return fallback;
  if (!/^[1-9]\d*$/.test(raw)) throw new Error(`${name} must be a whole number of ${unit}`);
  return Number(raw);
}
const holdServerSeconds = wholeNumber('HOLD_SERVER_SECONDS', 330);
const holdTimerSeconds = wholeNumber('HOLD_TIMER_SECONDS', 300);
if (holdTimerSeconds >= holdServerSeconds) {
  throw new Error('HOLD_TIMER_SECONDS must be less than HOLD_SERVER_SECONDS');
}

// CFG-16: how long a payment may stay PENDING before the gateway is asked about it (F/C-8).
const reconcileAfterMinutes = wholeNumber('RECONCILE_AFTER_MINUTES', 10, 'minutes');
const trustedProxyIp = process.env.TRUSTED_PROXY_IP || null;
if (trustedProxyIp && !isIP(trustedProxyIp)) {
  throw new Error('TRUSTED_PROXY_IP must be a single IP address');
}

export const config = Object.freeze({
  isDev: process.env.NODE_ENV !== 'production',
  port: Number(process.env.PORT ?? 3000),
  appBaseUrl: new URL(process.env.APP_BASE_URL),
  staffBaseUrl: new URL(process.env.STAFF_BASE_URL),
  trustedProxyIp,
  databaseUrl: process.env.DATABASE_URL,
  sessionSecret: process.env.SESSION_SECRET,
  gatewayUrl: process.env.GATEWAY_URL,
  // The gateway's address in the customer's browser, for W-13's form-action (app.js). The
  // default is the gateway's own (gateway/README.md).
  gatewayPublicUrl: new URL(process.env.GATEWAY_PUBLIC_URL || 'http://pay.localhost:4000'),
  // Payment factories validate these when payments are enabled. Do not require
  // payment secrets to run unrelated features or the configuration-free imports.
  gatewaySecret: process.env.GATEWAY_SECRET,
  tokenEncryptionKey: process.env.TOKEN_ENCRYPTION_KEY,
  // AD-14, US-SA-01 AC3 (T-73.4): the dedicated mailbox for break-glass sign-in codes. It must
  // not be any garage admin's or tech admin's address; break-glass.js refuses to send a code
  // if it is, or if it is missing. Not required to run the rest of the app.
  breakGlassEmail: process.env.BREAK_GLASS_EMAIL?.trim().toLowerCase() || undefined,
  checkout: Object.freeze({ holdServerSeconds, holdTimerSeconds }),
  reconcileAfterMinutes,
  smtp: {
    host: process.env.SMTP_HOST,
    port: Number(process.env.SMTP_PORT ?? 1025),
    from: process.env.MAIL_FROM,
    // Only for a real SMTP service that needs a login (NFR-SEC-11: .env only)
    user: process.env.SMTP_USER,
    password: process.env.SMTP_PASSWORD,
  },
});
