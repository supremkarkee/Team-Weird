import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import express from 'express';
import helmet from 'helmet';
import nunjucks from 'nunjucks';
import session from 'express-session';
import { csrfSync } from 'csrf-sync';
import { config } from './config/index.js';
import { attachUser, developmentSignInRouter, requireRole } from './shared/auth.js';
import { resolvePortal, requirePortal } from './shared/portal.js';
import { createSecurityLog } from './shared/securityLog.js';
import { pool } from './shared/db.js';
import { notFound, createErrorHandler } from './shared/errorHandler.js';
// import { securityLog } from "./shared/securityLog.js";                // Do not remove
import { formatPence } from './shared/money.js';
import { router as vehiclesRouter } from './modules/vehicles/index.js';
import { router as garageRouter } from './modules/garage/index.js';
const here = path.dirname(fileURLToPath(import.meta.url));

export function createApp() {
  const app = express();
  // 'trust proxy' stays OFF: the app is never behind a proxy, so client-supplied
  // X-Forwarded-* headers must never be believed.

  // 0. A request ID for logs (SECURITY_EVENT.request_id, AUDIT_EVENT.request_id)
  app.use((req, res, next) => {
    req.id = randomUUID();
    next();
  });

  // 1. Security headers on every response (NFR-SEC-10)
  app.use(helmet());

  // 2. Templates with automatic escaping (NFR-SEC-03)
  // Shared layouts and partials live in src/views; each module's screens live in
  // src/modules/<name>/views and are rendered as '<name>/views/<file>.njk'.
  const env = nunjucks.configure([path.join(here, 'views'), path.join(here, 'modules')], {
    autoescape: true,
    express: app,
    noCache: config.isDev,
  });
  env.addFilter('pence', formatPence); // {{ amount | pence }} -> $1,200.50
  app.set('view engine', 'njk');

  // 3. Static files (CSS and the small shared script)
  app.use('/static', express.static(path.join(here, 'public')));

  // 4. Which portal is this request for? Unknown hosts are refused.
  app.use(resolvePortal);

  // 5. Form bodies: flat fields only, small size limit
  app.use(express.urlencoded({ extended: false, limit: '20kb' }));

  // 6. Sessions. Host-only cookie (no Domain attribute), so app.localhost and
  //    staff.localhost each get their own (NFR-SEC-04).
  //    TODO Pair 1: replace the default memory store with a store over the ERD
  //    SESSION table that keeps only a hash of the session ID.
  app.use(
    session({
      name: 'sid',
      secret: config.sessionSecret,
      resave: false,
      saveUninitialized: false,
      rolling: true,
      cookie: {
        httpOnly: true,
        sameSite: 'lax',
        secure: !config.isDev, // local development runs over plain HTTP
        maxAge: 30 * 60 * 1000, // TODO Pair 1: 30 min customers, 15 min staff (AD-04)
      },
    }),
  );

  // req.user is always a validated { id, role } derived from the session.
  app.use(attachUser);

  // 7. CSRF: synchroniser token stored in the session, sent by forms as _csrf (NFR-SEC-08)
  const { csrfSynchronisedProtection, generateToken } = csrfSync({
    getTokenFromRequest: (req) => req.body?._csrf,
  });
  app.use((req, res, next) => {
    res.locals.csrfToken = generateToken(req);
    res.locals.portal = req.portal;
    next();
  });
  app.use(csrfSynchronisedProtection);

  // 8. Routes. Every guard is applied BEFORE the router it protects is mounted.
  app.get('/', (req, res) => {
    res.render(req.portal === 'STAFF' ? 'staff-home.njk' : 'home.njk');
  });

  // Temporary, explicitly enabled local-development sign-in stub for the
  // walking skeleton. It is protected by the CSRF middleware above.
  app.use('/__dev/sign-in', developmentSignInRouter);

  // US-VEH-01 to 03: customer portal only (NFR-SEC-01); the router itself requires CUSTOMER
  app.use('/vehicles', requirePortal('APP'), vehiclesRouter);
  // US-BK-17: Garage settings are restricted to garage administrators on the staff portal.
  app.use('/settings', requirePortal('STAFF'), requireRole('GARAGE_ADMIN'), garageRouter);

  // As more modules arrive, mount them the same way, never before their guards:
  // app.use('/schedule', requirePortal('STAFF'), operationsRouter);

  // 9. Not found, then errors (always last)
  app.use(notFound);
  app.use(createErrorHandler({ securityLog: createSecurityLog({ db: pool }) }));

  return app;
}
