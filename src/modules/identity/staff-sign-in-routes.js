// US-AUTH-03 staff sign-in (W-22, W-23) and US-AUTH-05 sign-out on the staff portal.
// Thin: validate, call the service, redirect (Post/Redirect/Get). app.js sends only
// staff-portal requests here, and the app-wide CSRF check runs for every POST first.
//
// Half-signed-in state: after the right password the session holds only
// signInStep = { userId } and no user, so every role guard still refuses it, and
// holdForSignInCode sends any other staff page back to the code page (AC5, MS-APP-12).
import { Router } from 'express';
import { validate } from '../../shared/validate.js';
import { createRateLimiters } from '../../shared/rateLimit.js';
import { ValidationError } from '../../shared/errors.js';
import { signInSchema, signInCodeSchema } from './validation.js';
import {
  STAFF_SIGN_IN,
  confirmSignInCode,
  resendSignInCode,
  startStaffSignIn,
} from './staff-sign-in-service.js';

const LOGIN = 'identity/views/staff-login.njk';
const CODE = 'identity/views/staff-code.njk';
const CODE_PATH = '/login/code';
// While a code is awaited, only these staff paths answer; everything else goes to CODE_PATH
const CODE_STEP_PATHS = new Set([CODE_PATH, `${CODE_PATH}/resend`, '/logout']);

const MESSAGES = Object.freeze({
  [STAFF_SIGN_IN.INVALID]: 'Your email or password is incorrect',
  [STAFF_SIGN_IN.LOCKED]: 'Your account is locked for 15 minutes. Try again later',
  [STAFF_SIGN_IN.WRONG_CODE]: 'That code is not right. Check the email and try again',
  [STAFF_SIGN_IN.EXPIRED_CODE]: 'That code has expired or been replaced. Request a new code',
});

function promisify(req, method) {
  return new Promise((resolve, reject) => {
    req.session[method]((err) => (err ? reject(err) : resolve()));
  });
}

/** The user ID waiting for a code, or undefined. Shape-checked: the session is our own. */
function pendingUserId(req) {
  const step = req.session?.signInStep;
  return typeof step?.userId === 'string' ? step.userId : undefined;
}

/**
 * US-AUTH-03 AC5, MS-APP-12: until the code is accepted, any other staff page sends the
 * session back to the code page. Mount on the app before every staff route.
 */
export function holdForSignInCode(req, res, next) {
  if (req.portal !== 'STAFF' || req.user || !pendingUserId(req)) return next();
  if (CODE_STEP_PATHS.has(req.path)) return next();
  return res.redirect(CODE_PATH);
}

/** Locked or no longer allowed: the code step is over, back to the password page. */
async function endCodeStep(req, res, outcome) {
  delete req.session.signInStep;
  await promisify(req, 'save');
  const status = outcome === STAFF_SIGN_IN.LOCKED ? 403 : 401;
  return res.status(status).render(LOGIN, { values: {}, errors: {}, failure: MESSAGES[outcome] });
}

/**
 * @param {{ securityLog: { record: Function }, sendMail: Function }} deps
 */
export function createStaffSignInRouter({ securityLog, sendMail }) {
  if (!securityLog || typeof securityLog.record !== 'function') {
    throw new TypeError('The staff sign-in router needs the security logger');
  }
  if (typeof sendMail !== 'function') {
    throw new TypeError('The staff sign-in router needs sendMail');
  }
  // NFR-SEC-05, AD-10: this router's own counters, separate from the customer portal's.
  // Entering the code has no limiter: wrong codes count toward the AD-02 lockout.
  const { signInPerIp, signInPerAccount, signInCodeResendPerIp, signInCodeResendPerAccount } =
    createRateLimiters({ securityLog });
  const router = Router();
  const deps = (req) => ({
    securityLog,
    sendMail,
    request: { ipAddress: req.ip, userAgent: req.get('user-agent'), requestId: req.id },
  });

  // W-22 Staff sign in
  router.get('/login', (req, res) => {
    res.render(LOGIN, { values: {}, errors: {} });
  });

  router.post('/login', signInPerIp, signInPerAccount, async (req, res) => {
    let input;
    try {
      input = validate(signInSchema, req.body);
    } catch (err) {
      if (!(err instanceof ValidationError)) throw err;
      return res
        .status(400)
        .render(LOGIN, { values: { email: req.body.email }, errors: err.fields });
    }

    const { outcome, userId } = await startStaffSignIn(input, deps(req));
    if (outcome !== STAFF_SIGN_IN.CODE_SENT) {
      const status = outcome === STAFF_SIGN_IN.LOCKED ? 403 : 401;
      return res
        .status(status)
        .render(LOGIN, { values: { email: input.email }, errors: {}, failure: MESSAGES[outcome] });
    }

    // NFR-SEC-04: a new session ID once the password is right (session fixation)
    await promisify(req, 'regenerate');
    req.session.portal = req.portal;
    req.session.signInStep = { userId };
    await promisify(req, 'save');
    return res.redirect(CODE_PATH);
  });

  // W-23 Emailed sign-in code
  router.get(CODE_PATH, (req, res) => {
    if (!pendingUserId(req)) return res.redirect('/login');
    return res.render(CODE, { errors: {} });
  });

  router.post(CODE_PATH, async (req, res) => {
    const userId = pendingUserId(req);
    if (!userId) return res.redirect('/login');

    let input;
    try {
      input = validate(signInCodeSchema, req.body);
    } catch (err) {
      if (!(err instanceof ValidationError)) throw err;
      return res.status(400).render(CODE, { errors: err.fields });
    }

    const { outcome, role } = await confirmSignInCode(userId, input.code, deps(req));
    if (outcome === STAFF_SIGN_IN.SIGNED_IN) {
      // NFR-SEC-04: another new session ID; AC1: the role comes from the account
      await promisify(req, 'regenerate');
      req.session.portal = req.portal;
      req.session.user = { id: userId, role };
      await promisify(req, 'save');
      return res.redirect('/');
    }
    if (outcome === STAFF_SIGN_IN.LOCKED || outcome === STAFF_SIGN_IN.INVALID) {
      return endCodeStep(req, res, outcome);
    }
    return res.status(401).render(CODE, { errors: {}, failure: MESSAGES[outcome] });
  });

  // W-23 "Resend code": the old code stops working
  router.post(
    `${CODE_PATH}/resend`,
    signInCodeResendPerIp,
    signInCodeResendPerAccount,
    async (req, res) => {
      const userId = pendingUserId(req);
      if (!userId) return res.redirect('/login');
      const { outcome } = await resendSignInCode(userId, deps(req));
      if (outcome !== STAFF_SIGN_IN.CODE_SENT) return endCodeStep(req, res, outcome);
      return res.render(CODE, { errors: {}, resent: true });
    },
  );

  // US-AUTH-05: sign-out (or giving up on the code) revokes the session on the server
  router.post('/logout', async (req, res) => {
    await promisify(req, 'destroy');
    res.clearCookie('sid', { path: '/' });
    return res.redirect('/login');
  });

  return router;
}
