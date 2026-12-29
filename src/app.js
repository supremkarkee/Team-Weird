import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import express from 'express';
import helmet from 'helmet';
import nunjucks from 'nunjucks';
import session from 'express-session';
import { csrfSync } from 'csrf-sync';
import { config } from './config/index.js';
import {
  attachUser,
  promptCustomerSignIn,
  refuseExpiredPost,
  requireCustomer,
  requireRole,
  requireStaff,
  showSessionExpired,
} from './shared/auth.js';
import { resolvePortal, requirePortal } from './shared/portal.js';
import { createSecurityLog } from './shared/securityLog.js';
import { pool } from './shared/db.js';
import {
  noteExpiredSession,
  PostgresSessionStore,
  SESSION_ABSOLUTE_TIMEOUTS_MS,
} from './shared/session-store.js';
import { ForbiddenError } from './shared/errors.js';
import { notFound, createErrorHandler } from './shared/errorHandler.js';
// import { securityLog } from "./shared/securityLog.js";                // Do not remove
import { formatPence } from './shared/money.js';
import { router as vehiclesRouter } from './modules/vehicles/index.js';
import { createConfirmEmailRouter, createProfileRouter } from './modules/accounts/index.js';
// T-50.3: from delete-routes.js, not index.js, so bookings (which imports the accounts
// index for billing) does not also load identity, vehicles and payments.
import { accountDeletedPage, createDeleteAccountRouter } from './modules/accounts/delete-routes.js';
import {
  createDashboardRouter,
  createManualSettlementRouter,
  createDayScheduleRouter,
  createBookingSearchRouter,
  createCancellationRouter,
  createGoodwillRouter,
  createReassignmentRouter,
} from './modules/operations/index.js';
import { router as garageRouter, listActiveServices, getSettings } from './modules/garage/index.js';
import {
  createPasswordResetRouter,
  createStaffPasswordResetRouter,
  createRegistrationRouter,
  createSignInRouter,
  createStaffSignInRouter,
  holdForSignInCode,
  createActivationRouter,
  createChangePasswordRouter,
} from './modules/identity/index.js';
import { sendMail as defaultSendMail } from './shared/mail.js';
// Imported from routes.js, not index.js, so importing bookings' public interface stays
// free of configuration and database setup for other modules (see bookings/index.js).
import {
  createAdminBookingRouter,
  continueCheckout,
} from './modules/bookings/admin-booking-routes.js';
import { createBookingRouter } from './modules/bookings/routes.js';
import { createTechnicianJobsRouter } from './modules/bookings/technician-routes.js';
// T-100: from its own file, like delete-routes.js
import { createCustomerDashboardRouter } from './modules/accounts/dashboard-routes.js';
import { createMyBookingsRouter } from './modules/bookings/my-bookings-routes.js';
// T-73.4: W-44 restore access, from its own file like the staff-accounts router
import { createRestoreAccessRouter } from './modules/staff/restore-access-routes.js';
// T-51.3: from routes.js, not index.js, so bookings and garage can import the staff
// module's index (listActiveTechnicians) without loading identity and mail.
import { createStaffAccountsRouter } from './modules/staff/routes.js';
import { createLogsRouter } from './modules/staff/logs-routes.js';
import { createPaymentsMonitorRouter } from './modules/staff/payments-monitor-routes.js';

const here = path.dirname(fileURLToPath(import.meta.url));

export function createApp({
  db = pool,
  sessionNow = () => new Date(),
  sendMail = defaultSendMail,
  paymentDeps, // tests only: a fake gateway ({ gateway, tokenCrypto }); the app leaves it out
  breakGlassEmail = config.breakGlassEmail, // AD-14; tests pass their own mailbox
} = {}) {
  const app = express();
  const securityLog = createSecurityLog({ db });
  const sessionStore = new PostgresSessionStore({
    db,
    secret: config.sessionSecret,
    now: sessionNow,
  });

  // NFR-SEC-09: only the configured Caddy peer may report HTTPS and the client IP.
  // Caddy replaces client-supplied X-Forwarded-* headers; direct runs trust no proxy.
  app.set('trust proxy', config.trustedProxyIp ?? false);

  // 0. A request ID for logs (SECURITY_EVENT.request_id, AUDIT_EVENT.request_id)
  app.use((req, res, next) => {
    req.id = randomUUID();
    next();
  });

  // 1. Security headers on every response (NFR-SEC-10). Helmet's defaults, except that no page
  // may be framed at all, not even by this site: frame-ancestors 'none' and X-Frame-Options
  // DENY (MS-APP-14, T-74.4). No page uses a frame.
  const noFraming = { frameAncestors: ["'none'"] };
  app.use(
    helmet({
      contentSecurityPolicy: { directives: noFraming },
      frameguard: { action: 'deny' },
    }),
  );

  // Pay on W-13 posts to us and is then redirected to the gateway's card page (F/C-1).
  // Browsers check form-action on that redirect too, so the checkout pages, and only they,
  // also allow the gateway's origin. Every other directive is the same as above.
  app.use(
    ['/book/hold', '/admin/book/hold/:id', '/admin/book/hold/:id/pay'],
    helmet.contentSecurityPolicy({
      directives: { ...noFraming, formAction: ["'self'", config.gatewayPublicUrl.origin] },
    }),
  );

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
  // The cross-site GET has no Strict staff cookie. Do not create a replacement session.
  app.get('/admin/book/hold/:id/continue', requirePortal('STAFF'), continueCheckout);

  // 5. Form bodies: flat fields only, small size limit
  app.use(express.urlencoded({ extended: false, limit: '20kb' }));

  // 6. Sessions. Host-only cookies have no Domain attribute, so app.localhost
  // and staff.localhost each get their own cookie (NFR-SEC-04).
  const localHttpDevelopment =
    process.env.NODE_ENV === 'development' &&
    config.appBaseUrl.protocol === 'http:' &&
    config.staffBaseUrl.protocol === 'http:' &&
    [config.appBaseUrl.hostname, config.staffBaseUrl.hostname].every(
      (hostname) =>
        hostname === 'localhost' || hostname === '127.0.0.1' || hostname.endsWith('.localhost'),
    );

  const secureCookie = !localHttpDevelopment;

  app.use(noteExpiredSession);
  app.use(
    session({
      store: sessionStore,
      name: 'sid',
      secret: config.sessionSecret,
      resave: false,
      saveUninitialized: false,
      rolling: true,
      cookie: (req) => ({
        httpOnly: true,
        sameSite: req.portal === 'STAFF' ? 'strict' : 'lax',
        secure: secureCookie,
        // The server ends the session (US-AUTH-06): idle and absolute limits are in the session
        // store. The cookie lasts the absolute limit, so that a browser coming back after an idle
        // timeout still says which session it had and gets W-46.
        maxAge: SESSION_ABSOLUTE_TIMEOUTS_MS[req.portal],
      }),
    }),
  );

  // A copied cookie must not cross portals, even if a client ignores the
  // host-only cookie boundary. The store also records the portal in SESSION.
  app.use((req, res, next) => {
    // Sessions created by the old HTTP setup may still store secure: false.
    // Upgrade their rolling cookie as well as cookies for newly issued sessions.
    if (secureCookie) req.session.cookie.secure = true;

    if (req.session.portal && req.session.portal !== req.portal) {
      return req.session.destroy((err) => {
        if (err) return next(err);
        res.clearCookie('sid', { path: '/' });
        return next(new ForbiddenError('cross_portal_session'));
      });
    }

    if (!req.session.portal) req.session.portal = req.portal;

    return next();
  });

  // req.user is always a validated { id, role } derived from the session.
  app.use(attachUser);

  // 7. CSRF: synchroniser token stored in the session, sent by forms as _csrf (NFR-SEC-08)
  const { csrfSynchronisedProtection, generateToken } = csrfSync({
    getTokenFromRequest: (req) => req.body?._csrf,
  });

  app.use((req, res, next) => {
    res.locals.csrfToken = generateToken(req);
    res.locals.portal = req.portal;
    res.locals.signedIn = Boolean(req.user); // layouts show Sign out only when signed in
    res.locals.staffNavigation =
      req.user?.role === 'GARAGE_ADMIN'
        ? [
            { href: '/schedule', label: 'Day schedule' },
            { href: '/admin/bookings', label: 'Booking search' },
            { href: '/admin/book', label: 'Book for a customer' },
            { href: '/settings', label: 'Garage settings' },
          ]
        : req.user?.role === 'TECHNICIAN'
          ? [{ href: '/jobs', label: 'My jobs' }]
          : req.user?.role === 'TECH_ADMIN'
            ? [
                { href: '/staff-accounts', label: 'Staff accounts' },
                { href: '/logs', label: 'Logs' },
                { href: '/payments-monitor', label: 'Payments monitor' },
              ]
            : [];
    // T-100: the navigation on every customer page (W-07)
    if (req.user?.role === 'CUSTOMER') {
      res.locals.customerNavigation = [
        { href: '/dashboard', label: 'Dashboard' },
        { href: '/bookings', label: 'Bookings' },
        { href: '/vehicles', label: 'Vehicles' },
        { href: '/profile', label: 'Profile' },
      ];
    }
    // T-73.4: the break-glass super admin only restores admin access (AD-08)
    if (req.user?.role === 'SUPER_ADMIN') {
      res.locals.staffNavigation = [{ href: '/restore-access', label: 'Restore access' }];
    }
    next();
  });

  app.use(refuseExpiredPost);
  app.use(csrfSynchronisedProtection);

  // US-AUTH-03 AC5, MS-APP-12: half-signed-in staff (password right, code not yet)
  // reach only the code page. Before every route, so no staff page can be reached early.
  app.use(holdForSignInCode);

  // 8. Routes. Every guard is applied BEFORE the router it protects is mounted.
  // W-28: only fully authenticated garage admins on the staff portal take this route.
  app.use(createDashboardRouter(db));
  // W-01 / US-PUB-01: the public home page. It uses only these two garage reads and
  // passes on only the fields the page shows, so no customer, booking, staff or
  // availability data can reach it (AC3). Contact details are garage settings (T-23.2).
  app.get('/', async (req, res) => {
    if (req.portal === 'STAFF') {
      if (req.sessionExpired) return showSessionExpired(req, res); // W-46
      return res.render('staff-home.njk');
    }
    const [services, settings] = await Promise.all([
      listActiveServices({ db }),
      getSettings({ db }),
    ]);
    return res.render('home.njk', {
      services,
      openingWeekdays: settings.operatingWeekdays,
      openingTime: settings.openingTime,
      closingTime: settings.closingTime,
      contact: {
        phone: settings.contactPhone,
        email: settings.contactEmail,
        address: settings.contactAddress,
      },
    });
  });

  // US-AUTH-01: public registration and email verification (W-02, W-03), customer portal only
  app.use(['/signup', '/verify-email'], requirePortal('APP'));
  app.use(createRegistrationRouter({ sendMail, securityLog }));

  // /login and /logout exist on both portals, each with its own router:
  // US-AUTH-02, US-AUTH-05: customer sign-in and sign-out (W-04) on the customer portal;
  // US-AUTH-03, US-AUTH-05: staff sign-in with an emailed code (W-22, W-23) on the staff portal.
  const customerSignIn = createSignInRouter({ securityLog });
  const staffSignIn = createStaffSignInRouter({ securityLog, sendMail, breakGlassEmail });
  app.use((req, res, next) =>
    (req.portal === 'STAFF' ? staffSignIn : customerSignIn)(req, res, next),
  );

  // US-AUTH-08: password reset (W-05, W-06). Forgot password is on the customer portal only:
  // staff ask the tech admin. W-06 is on both portals, each with its own router, for links
  // the tech admin sends (T-51.3, US-STF-04); each accepts only its own accounts' links.
  app.use('/forgot-password', requirePortal('APP'));
  const customerReset = createPasswordResetRouter({ sendMail, securityLog });
  const staffReset = createStaffPasswordResetRouter({ securityLog });
  app.use((req, res, next) =>
    (req.portal === 'STAFF' ? staffReset : customerReset)(req, res, next),
  );

  // US-AUTH-07: any signed-in user changes their password (W-20) at /change-password on
  // their own portal (EC-40). A signed-out customer is sent to sign in first (US-PUB-02).
  const signedInOnThisPortal = (req, res, next) =>
    req.portal === 'STAFF'
      ? requireStaff(req, res, next)
      : promptCustomerSignIn(req, res, () => requireCustomer(req, res, next));
  app.use('/change-password', signedInOnThisPortal, createChangePasswordRouter({ securityLog }));

  // T-100: the customer's home after signing in (W-07). The router itself requires CUSTOMER.
  app.use(
    '/dashboard',
    requirePortal('APP'),
    promptCustomerSignIn,
    createCustomerDashboardRouter(),
  );

  // US-VEH-01 to 03: customer portal only (NFR-SEC-01); the router itself requires CUSTOMER
  // US-PUB-02: a signed-out visitor is sent to sign in and comes back afterwards. Put
  // promptCustomerSignIn in front of every customer-only router.
  app.use('/vehicles', requirePortal('APP'), promptCustomerSignIn, vehiclesRouter);

  // US-ACC-03: delete my account (W-21), mounted before /profile so it is matched first
  app.use(
    '/profile/delete',
    requirePortal('APP'),
    promptCustomerSignIn,
    createDeleteAccountRouter({ securityLog }),
  );
  app.get('/account-deleted', requirePortal('APP'), accountDeletedPage);

  // US-ACC-01: a customer's own profile (W-18), customer portal only, like /vehicles.
  // The router itself requires CUSTOMER and takes the ID from the session (AC3).
  app.use(
    '/profile',
    requirePortal('APP'),
    promptCustomerSignIn,
    createProfileRouter({ securityLog, sendMail }),
  );

  // US-ACC-02: the link from the email-change email. Customer portal only; no sign-in
  // needed, because the link proves the new inbox (EC-45).
  app.use(
    '/confirm-email',
    requirePortal('APP'),
    createConfirmEmailRouter({ securityLog, sendMail }),
  );

  // US-BK-01: booking steps 1 and 2 (W-11, W-12), customer portal only (NFR-SEC-01);
  // the router itself requires CUSTOMER and applies the AD-10 availability limiter.
  // US-PUB-02: signed out, booking sends you to sign in and back, like /vehicles.
  app.use(
    '/book',
    requirePortal('APP'),
    promptCustomerSignIn,
    createBookingRouter({ securityLog, paymentDeps }),
  );

  // US-BK-07, US-BK-04, US-BK-05: a customer's own bookings (W-15) and cancelling one (W-17),
  // customer portal only; the router itself requires CUSTOMER.
  app.use(
    '/bookings',
    requirePortal('APP'),
    promptCustomerSignIn,
    createMyBookingsRouter({ paymentDeps }),
  );

  // US-AUTH-04: new staff set their own password from the emailed link (W-24), staff portal only
  app.use('/activate', requirePortal('STAFF'), createActivationRouter({ securityLog }));

  // T-73.4: W-44 restore access (US-SA-02, AD-08), break-glass super admin only (NFR-SEC-01)
  app.use(
    '/restore-access',
    requirePortal('STAFF'),
    requireRole('SUPER_ADMIN'),
    createRestoreAccessRouter({ sendMail }),
  );

  // T-51.3: W-39, W-40 staff accounts (US-STF-01 to US-STF-04), tech admin only (NFR-SEC-01)
  app.use(
    '/staff-accounts',
    requirePortal('STAFF'),
    requireRole('TECH_ADMIN'),
    createStaffAccountsRouter({ sendMail }),
  );

  // T-71.4: W-41 logs (US-STF-05, ERD §7), tech admin only (NFR-SEC-01) and GET only
  app.use('/logs', requirePortal('STAFF'), requireRole('TECH_ADMIN'), createLogsRouter({ db }));

  // T-72.4: W-42 payments monitor (US-STF-06, AD-06), tech admin only (NFR-SEC-01), GET only
  app.use(
    '/payments-monitor',
    requirePortal('STAFF'),
    requireRole('TECH_ADMIN'),
    createPaymentsMonitorRouter({ db, paymentDeps }),
  );

  // W-34: only the initiating garage administrator can access their checkout.
  app.use(
    '/admin/book',
    requirePortal('STAFF'),
    requireRole('GARAGE_ADMIN'),
    createAdminBookingRouter({ securityLog, paymentDeps }),
  );
  // US-BK-17: Garage settings are restricted to garage administrators on the staff portal.
  app.use('/settings', requirePortal('STAFF'), requireRole('GARAGE_ADMIN'), garageRouter);

  // T-68.4 / US-BK-15: administrator manual settlement.
  // The settlement router enforces staff portal and administrator access.
  app.use(createManualSettlementRouter({ db }));

  // W-29 (US-BK-11/12): operational schedule, garage administrators only.
  app.use(
    '/schedule',
    requirePortal('STAFF'),
    requireRole('GARAGE_ADMIN'),
    createDayScheduleRouter({ db }),
  );

  app.use(
    '/admin/bookings',
    requirePortal('STAFF'),
    requireRole('GARAGE_ADMIN'),
    createBookingSearchRouter({ db }),
  );
  // T-59.3 / US-BK-13: W-33 administrator booking cancellation.
  app.use(createCancellationRouter({ db, paymentDeps }));

  // T-67.4 / US-BK-14: W-38 administrator goodwill refund.
  app.use(createGoodwillRouter({ db, paymentDeps }));
  // T-58.3 / W-32: Staff booking reassignment and rescheduling.
  // The router enforces staff portal and garage administrator access.
  app.use('/admin/bookings', createReassignmentRouter({ db }));
  // US-BK-09: only fully signed-in technicians on the staff portal can read assigned jobs.
  app.use(
    '/jobs',
    requirePortal('STAFF'),
    requireRole('TECHNICIAN'),
    createTechnicianJobsRouter({ db, paymentDeps }),
  );

  // 9. Not found, then errors (always last)
  app.use(notFound);
  app.use(createErrorHandler({ securityLog }));

  return app;
}
