// US-AUTH-02 customer sign-in (W-04) and US-AUTH-05 sign-out.
// Thin: validate, call the service, redirect (Post/Redirect/Get).
// app.js lets only the customer portal reach /login and /logout
// (requirePortal('APP')), and the app-wide CSRF check runs for every POST first.
import { Router } from 'express';
import { validate } from '../../shared/validate.js';
import { ValidationError } from '../../shared/errors.js';
import { signInSchema } from './validation.js';
import { signIn, SIGN_IN } from './sign-in-service.js';

const LOGIN = 'identity/views/login.njk';

// Until the dashboard (W-07) exists, customers land on My vehicles (W-08).
// T-31.1 sends them back to the page they came from instead.
const AFTER_SIGN_IN = '/vehicles';

const MESSAGES = Object.freeze({
  [SIGN_IN.INVALID]: 'Your email or password is incorrect',
  [SIGN_IN.LOCKED]: 'Your account is locked for 15 minutes. Try again later',
});

function regenerate(req) {
  return new Promise((resolve, reject) => {
    req.session.regenerate((err) => (err ? reject(err) : resolve()));
  });
}

function save(req) {
  return new Promise((resolve, reject) => {
    req.session.save((err) => (err ? reject(err) : resolve()));
  });
}

function destroy(req) {
  return new Promise((resolve, reject) => {
    req.session.destroy((err) => (err ? reject(err) : resolve()));
  });
}

/**
 * @param {{ securityLog: { record: Function } }} deps The shared security logger.
 */
export function createSignInRouter({ securityLog }) {
  if (!securityLog || typeof securityLog.record !== 'function') {
    throw new TypeError('The sign-in router needs the security logger');
  }
  const router = Router();

  // W-04 Customer sign in
  router.get('/login', (req, res) => {
    res.render(LOGIN, { values: {}, errors: {} });
  });

  router.post('/login', async (req, res) => {
    let input;
    try {
      input = validate(signInSchema, req.body);
    } catch (err) {
      if (err instanceof ValidationError) {
        // Never re-fill the password
        const values = { email: req.body.email };
        return res.status(400).render(LOGIN, { values, errors: err.fields });
      }
      throw err;
    }

    const { outcome, userId } = await signIn(input, {
      securityLog,
      request: { ipAddress: req.ip, userAgent: req.get('user-agent'), requestId: req.id },
    });

    if (outcome === SIGN_IN.SIGNED_IN) {
      // NFR-SEC-04: a new session ID at sign-in; the old one is revoked (session fixation)
      await regenerate(req);
      req.session.portal = req.portal;
      req.session.user = { id: userId, role: 'CUSTOMER' };
      await save(req);
      return res.redirect(AFTER_SIGN_IN);
    }

    const values = { email: input.email };
    if (outcome === SIGN_IN.UNVERIFIED) {
      // AC2: asked to verify, with a way to get a new link (posts to /verify-email/resend)
      return res.status(403).render(LOGIN, { values, errors: {}, unverified: true });
    }
    return res.status(401).render(LOGIN, { values, errors: {}, failure: MESSAGES[outcome] });
  });

  // US-AUTH-05: sign-out revokes the session on the server, not just the cookie
  router.post('/logout', async (req, res) => {
    await destroy(req);
    res.clearCookie('sid', { path: '/' });
    return res.redirect('/login');
  });

  return router;
}
