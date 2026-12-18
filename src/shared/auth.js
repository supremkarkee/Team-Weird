import { Router } from 'express';
import { AUTH_FIXTURES } from './auth-fixtures.js';

const CUSTOMER_PORTAL = 'APP';
const STAFF_PORTAL = 'STAFF';

export const USER_ROLES = Object.freeze([
  'CUSTOMER',
  'TECHNICIAN',
  'SUPPORT',
  'GARAGE_ADMIN',
  'TECH_ADMIN',
  'SUPER_ADMIN',
]);

const STAFF_ROLES = Object.freeze(['TECHNICIAN', 'GARAGE_ADMIN', 'TECH_ADMIN', 'SUPER_ADMIN']);

// These are fictional, fixed identities for local development only. The role
// is selected from this allowlist; it is never copied from an arbitrary user
// supplied identity or privilege value.
const DEVELOPMENT_IDENTITIES = AUTH_FIXTURES;

const DEVELOPMENT_ROLES_BY_PORTAL = Object.freeze({
  [CUSTOMER_PORTAL]: Object.freeze(['CUSTOMER']),
  [STAFF_PORTAL]: Object.freeze([...STAFF_ROLES]),
});

const forbidden = () => Object.assign(new Error('Forbidden'), { status: 403 });

function isKnownRole(role) {
  return typeof role === 'string' && USER_ROLES.includes(role);
}

function isSessionUser(user) {
  return (
    user &&
    typeof user === 'object' &&
    typeof user.id === 'string' &&
    user.id.length > 0 &&
    isKnownRole(user.role)
  );
}

const LOOPBACK = new Set(['127.0.0.1', '::1', '::ffff:127.0.0.1']);

function isPrivatePeer(address = '') {
  const a = address.replace(/^::ffff:/, '');
  return /^10\./.test(a) || /^192\.168\./.test(a) || /^172\.(1[6-9]|2\d|3[01])\./.test(a);
}

function isAllowedPeer(address) {
  if (LOOPBACK.has(address)) return true;
  // Docker's published port delivers host traffic from the bridge address.
  // Safe only because docker-compose binds the port to 127.0.0.1.
  return process.env.DEV_SIGN_IN_DOCKER === 'true' && isPrivatePeer(address);
}

/**
 * Attach the only application identity representation to each request.
 * Production authentication will populate req.session.user after sign-in.
 */
export function attachUser(req, res, next) {
  const sessionUser = req.session?.user;
  const sessionPortal = req.session?.portal;

  // The portal marker prevents a copied cookie from being used across the two
  // portals. Sessions created by future production authentication must set it.
  if (!sessionPortal || sessionPortal !== req.portal) return next();

  if (isSessionUser(sessionUser)) {
    req.user = Object.freeze({ id: sessionUser.id, role: sessionUser.role });
  }

  return next();
}

/**
 * Middleware signature for protected routes: requireRole('TECH_ADMIN')
 * or requireRole('CUSTOMER', 'TECHNICIAN').
 */
export function requireRole(...roles) {
  // Fail at start-up, not silently at request time, if a route is set up
  // with no roles or a misspelt role (e.g. 'CUSTOMR').
  if (roles.length === 0 || !roles.every(isKnownRole)) {
    throw new TypeError(
      `requireRole needs at least one known role, got: ${roles.join(', ') || 'none'}`,
    );
  }
  const allowedRoles = new Set(roles);

  return (req, res, next) => {
    if (!req.user || !allowedRoles.has(req.user.role)) {
      return next(forbidden());
    }
    return next();
  };
}

function requirePortalRole(portal, ...roles) {
  const roleGuard = requireRole(...roles);

  return (req, res, next) => {
    if (req.portal !== portal) return next(forbidden());
    return roleGuard(req, res, next);
  };
}

/**
 * US-PUB-02 AC1: a visitor who is not signed in on the customer portal is sent to the
 * sign-in page (W-04, which links to Register) instead of a 403. For a GET, the page they
 * asked for goes with them as ?next= so they come back to it after signing in (AC2);
 * the sign-in page checks it is a same-site path (AC3). A form posted while signed out is
 * not replayed, so other methods go to /login without it. Signed-in users and the staff
 * portal pass straight through to the route's own guards (requirePortal, requireRole).
 */
export function promptCustomerSignIn(req, res, next) {
  if (req.user || req.portal !== CUSTOMER_PORTAL) return next();
  if (req.method === 'GET' || req.method === 'HEAD') {
    return res.redirect(`/login?next=${encodeURIComponent(req.originalUrl)}`);
  }
  return res.redirect(303, '/login');
}

/** Customer-only routes belong to the APP portal. */
export const requireCustomer = requirePortalRole(CUSTOMER_PORTAL, 'CUSTOMER');

/** Staff routes allow only roles with staff capabilities. */
export const requireStaff = requirePortalRole(STAFF_PORTAL, ...STAFF_ROLES);

function isLocalDevelopmentHost(hostname) {
  return (
    hostname === 'localhost' ||
    hostname === '127.0.0.1' ||
    hostname === '::1' ||
    hostname?.endsWith('.localhost')
  );
}

/**
 * The temporary sign-in stub is opt-in and intentionally unavailable outside
 * an explicitly enabled local development process.
 */
export function isDevelopmentSignInEnabled(req) {
  return (
    process.env.NODE_ENV === 'development' &&
    process.env.DEV_SIGN_IN_ENABLED === 'true' &&
    isAllowedPeer(req.socket.remoteAddress) &&
    isLocalDevelopmentHost(req.hostname)
  );
}

function developmentRolesForPortal(portal) {
  return (DEVELOPMENT_ROLES_BY_PORTAL[portal] ?? [])
    .map((role) => DEVELOPMENT_IDENTITIES[role])
    .filter(Boolean);
}

function renderDevelopmentSignIn(req, res, status = 200, error = undefined) {
  if (!isDevelopmentSignInEnabled(req)) {
    return res.status(404).render('errors/404.njk');
  }

  return res.status(status).render('dev-sign-in.njk', {
    identities: developmentRolesForPortal(req.portal),
    error,
  });
}

function regenerateSession(req) {
  return new Promise((resolve, reject) => {
    req.session.regenerate((err) => {
      if (err) return reject(err);
      return resolve();
    });
  });
}

function saveSession(req) {
  return new Promise((resolve, reject) => {
    req.session.save((err) => {
      if (err) return reject(err);
      return resolve();
    });
  });
}

/** Temporary local-only role picker. Remove when production auth lands. */
export const developmentSignInRouter = Router();

developmentSignInRouter.get('/', (req, res) => renderDevelopmentSignIn(req, res));

developmentSignInRouter.post('/', async (req, res, next) => {
  if (!isDevelopmentSignInEnabled(req)) {
    return res.status(404).render('errors/404.njk');
  }

  const role = req.body?.role;
  const allowedRoles = DEVELOPMENT_ROLES_BY_PORTAL[req.portal] ?? [];
  const identity =
    typeof role === 'string' && allowedRoles.includes(role)
      ? DEVELOPMENT_IDENTITIES[role]
      : undefined;

  if (!identity) {
    return renderDevelopmentSignIn(req, res, 400, 'Choose a valid development identity.');
  }

  try {
    await regenerateSession(req);
    req.session.user = { id: identity.id, role: identity.role };
    req.session.portal = req.portal;
    await saveSession(req);
    return res.redirect('/');
  } catch (err) {
    return next(err);
  }
});
