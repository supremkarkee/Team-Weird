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

/**
 * Attach the only application identity representation to each request.
 * Sign-in (customer password, or staff password and emailed code) sets req.session.user.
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
 * US-AUTH-06, W-46: the session timed out, so say so and offer to sign in again. For a customer's
 * GET, the sign-in link carries the page they asked for (US-PUB-02); the sign-in page checks it.
 */
export function showSessionExpired(req, res) {
  const canReturn = req.portal === CUSTOMER_PORTAL && ['GET', 'HEAD'].includes(req.method);
  const signInUrl = canReturn ? `/login?next=${encodeURIComponent(req.originalUrl)}` : '/login';
  res.set('Cache-Control', 'no-store');
  return res.status(401).render('errors/session-expired.njk', { signInUrl });
}

/**
 * W-46 for a form posted after the session timed out. Mount before the CSRF check, which would
 * refuse it with a 403: the token went with the session. Nothing posted is processed.
 */
export function refuseExpiredPost(req, res, next) {
  if (!req.sessionExpired || ['GET', 'HEAD', 'OPTIONS'].includes(req.method)) return next();
  return showSessionExpired(req, res);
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
    if (!req.user && req.sessionExpired) return showSessionExpired(req, res);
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
  if (req.sessionExpired) return showSessionExpired(req, res); // W-46, US-AUTH-06
  if (req.method === 'GET' || req.method === 'HEAD') {
    return res.redirect(`/login?next=${encodeURIComponent(req.originalUrl)}`);
  }
  return res.redirect(303, '/login');
}

/** Customer-only routes belong to the APP portal. */
export const requireCustomer = requirePortalRole(CUSTOMER_PORTAL, 'CUSTOMER');

/** Staff routes allow only roles with staff capabilities. */
export const requireStaff = requirePortalRole(STAFF_PORTAL, ...STAFF_ROLES);
