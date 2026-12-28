// US-AUTH-03 staff sign-in (W-22, W-23) and US-AUTH-05 sign-out on the staff portal.
// Thin: validate, call the service, redirect (Post/Redirect/Get). app.js sends only
// staff-portal requests here, and the app-wide CSRF check runs for every POST first.
//
// Half-signed-in state: after the right password the session holds only
// signInStep = { userId } and no user, so every role guard still refuses it, and
// holdForSignInCode sends any other staff page back to the code page (AC5, MS-APP-12).
//
// T-73.4 break glass (US-SA-01, US-SA-03, W-43, W-45, EC-52): for the super admin an accepted
// code moves the step on to signInStep = { userId, stage: 'RECOVERY' }, still with no user,
// and only the recovery code page answers. Any wrong factor ends the attempt with the generic
// message. At sign-out the super admin's recovery code is replaced and shown once (W-45).
import { Router } from 'express';
import { validate } from '../../shared/validate.js';
import { createRateLimiters } from '../../shared/rateLimit.js';
import { ValidationError } from '../../shared/errors.js';
import { config } from '../../config/index.js';
import { recoveryCodeSchema, signInSchema, signInCodeSchema } from './validation.js';
import {
  STAFF_SIGN_IN,
  confirmSignInCode,
  resendSignInCode,
  startStaffSignIn,
} from './staff-sign-in-service.js';
import { BREAK_GLASS, confirmRecoveryCode, replaceRecoveryCode } from './break-glass.js';

const LOGIN = 'identity/views/staff-login.njk';
const CODE = 'identity/views/staff-code.njk';
const RECOVERY = 'identity/views/staff-recovery-code.njk';
const NEW_RECOVERY_CODE = 'identity/views/staff-new-recovery-code.njk';
const CODE_PATH = '/login/code';
const RECOVERY_PATH = '/login/recovery-code';
// While a code is awaited, only these staff paths answer; everything else goes to CODE_PATH
const CODE_STEP_PATHS = new Set([CODE_PATH, `${CODE_PATH}/resend`, '/logout']);
// Break glass, code accepted: only the recovery code page and Cancel answer
const RECOVERY_STEP_PATHS = new Set([RECOVERY_PATH, '/logout']);
const RECOVERY_STAGE = 'RECOVERY';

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

/** US-SA-01: true once the break-glass code was accepted and the recovery code is due. */
function awaitingRecoveryCode(req) {
  return pendingUserId(req) !== undefined && req.session.signInStep.stage === RECOVERY_STAGE;
}

/**
 * US-AUTH-03 AC5, MS-APP-12: until the code is accepted, any other staff page sends the
 * session back to the code page. Mount on the app before every staff route.
 */
export function holdForSignInCode(req, res, next) {
  if (req.portal !== 'STAFF' || req.user || !pendingUserId(req)) return next();
  if (awaitingRecoveryCode(req)) {
    return RECOVERY_STEP_PATHS.has(req.path) ? next() : res.redirect(RECOVERY_PATH);
  }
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
 * @param {{ securityLog: { record: Function }, sendMail: Function, breakGlassEmail?: string }}
 *   deps breakGlassEmail: the AD-14 mailbox, from configuration (tests pass their own)
 */
export function createStaffSignInRouter({
  securityLog,
  sendMail,
  breakGlassEmail = config.breakGlassEmail,
}) {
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
    breakGlassEmail,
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

    const { outcome, userId, breakGlass } = await startStaffSignIn(input, deps(req));
    if (outcome !== STAFF_SIGN_IN.CODE_SENT) {
      const status = outcome === STAFF_SIGN_IN.LOCKED ? 403 : 401;
      return res
        .status(status)
        .render(LOGIN, { values: { email: input.email }, errors: {}, failure: MESSAGES[outcome] });
    }

    // NFR-SEC-04: a new session ID once the password is right (session fixation)
    await promisify(req, 'regenerate');
    req.session.portal = req.portal;
    // breakGlass only changes W-23's wording: the code went to the break-glass mailbox
    req.session.signInStep = breakGlass ? { userId, breakGlass: true } : { userId };
    await promisify(req, 'save');
    return res.redirect(CODE_PATH);
  });

  // W-23 Emailed sign-in code
  router.get(CODE_PATH, (req, res) => {
    if (!pendingUserId(req)) return res.redirect('/login');
    return res.render(CODE, { errors: {}, breakGlass: req.session.signInStep.breakGlass === true });
  });

  router.post(CODE_PATH, async (req, res) => {
    const userId = pendingUserId(req);
    if (!userId) return res.redirect('/login');
    if (awaitingRecoveryCode(req)) return res.redirect(RECOVERY_PATH);

    const breakGlass = req.session.signInStep.breakGlass === true;
    let input;
    try {
      input = validate(signInCodeSchema, req.body);
    } catch (err) {
      if (!(err instanceof ValidationError)) throw err;
      // US-SA-01 AC2: for break glass a missing code is a wrong one (generic, and it counts)
      if (!breakGlass) return res.status(400).render(CODE, { errors: err.fields });
      input = { code: '' };
    }

    const { outcome, role } = await confirmSignInCode(userId, input.code, deps(req));
    if (outcome === STAFF_SIGN_IN.RECOVERY_CODE_NEEDED) {
      // US-SA-01: still no user in the session; only the recovery code page answers now
      req.session.signInStep = { userId, stage: RECOVERY_STAGE };
      await promisify(req, 'save');
      return res.redirect(RECOVERY_PATH);
    }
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
      return res.render(CODE, {
        errors: {},
        resent: true,
        breakGlass: req.session.signInStep?.breakGlass === true,
      });
    },
  );

  // W-43 step 3, US-SA-01: the offline recovery code. No rate limiter, as for the emailed
  // code: every wrong one counts toward the AD-02 lockout, and ends the attempt.
  router.get(RECOVERY_PATH, (req, res) => {
    if (!awaitingRecoveryCode(req)) return res.redirect('/login');
    return res.render(RECOVERY, {});
  });

  router.post(RECOVERY_PATH, async (req, res) => {
    if (!awaitingRecoveryCode(req)) return res.redirect('/login');
    const userId = pendingUserId(req);
    const { recoveryCode } = validate(recoveryCodeSchema, req.body);

    const { outcome, role } = await confirmRecoveryCode(userId, recoveryCode, deps(req));
    if (outcome !== BREAK_GLASS.SIGNED_IN) {
      // AC2: the generic message, back to the password page; the next try starts again
      return endCodeStep(
        req,
        res,
        outcome === BREAK_GLASS.LOCKED ? STAFF_SIGN_IN.LOCKED : STAFF_SIGN_IN.INVALID,
      );
    }

    // NFR-SEC-04: a new session ID; the role comes from the account
    await promisify(req, 'regenerate');
    req.session.portal = req.portal;
    req.session.user = { id: userId, role };
    await promisify(req, 'save');
    return res.redirect('/restore-access');
  });

  // US-AUTH-05: sign-out (or giving up on the code) revokes the session on the server
  router.post('/logout', async (req, res) => {
    const superAdminId = req.user?.role === 'SUPER_ADMIN' ? req.user.id : undefined;
    await promisify(req, 'destroy');
    res.clearCookie('sid', { path: '/' });
    if (superAdminId === undefined) return res.redirect('/login');

    // US-SA-03 AC1, AD-09 (W-45): the super admin's recovery code is replaced at sign-out and
    // the new one is shown once. The session has already ended: if the replacement fails,
    // the old code still works, so break glass is never left without a code anyone knows.
    const recoveryCode = await replaceRecoveryCode(superAdminId);
    res.set('Cache-Control', 'no-store');
    res.locals.signedIn = false;
    return res.render(NEW_RECOVERY_CODE, { recoveryCode });
  });

  return router;
}
