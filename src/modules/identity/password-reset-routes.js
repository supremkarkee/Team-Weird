// US-AUTH-08 password reset: W-05 Forgot password and W-06 Set new password.
// T-51.3 (US-STF-04): W-06 also on the staff portal, for links the tech admin sends.
// Thin: rate limits, validate, call the service, redirect (Post/Redirect/Get).
// app.js lets only the customer portal reach /forgot-password; /reset-password is on both
// portals, each with its own router. The app-wide CSRF check runs for every POST first.
// These pages are public: the customer cannot sign in.
import { Router } from 'express';
import { validate } from '../../shared/validate.js';
import { ValidationError } from '../../shared/errors.js';
import { sendMail as defaultSendMail } from '../../shared/mail.js';
import { createRateLimiters } from '../../shared/rateLimit.js';
import { forgotPasswordSchema, isToken, resetPasswordSchema } from './validation.js';
import * as service from './password-reset-service.js';

const FORGOT = 'identity/views/forgot-password.njk';
const RESET = 'identity/views/reset-password.njk';
const LAYOUTS = Object.freeze({ APP: 'layouts/public.njk', STAFF: 'layouts/staff.njk' });

/**
 * W-06 Set new password, for one portal. Each portal accepts only links for its own
 * accounts (resetPassword checks), and logs PASSWORD_CHANGED for that portal.
 */
function addResetRoutes(router, { securityLog, portal }) {
  const view = (locals) => ({ layout: LAYOUTS[portal], portal, ...locals });

  // W-06: the link from the email only shows the form, with the token in a hidden field.
  // The token is checked and used up on the POST only, because mail scanners open links.
  router.get('/reset-password', (req, res) => {
    const token = req.query.token;
    if (!isToken(token)) return res.status(400).render(RESET, view({ state: 'invalid' }));
    return res.render(RESET, view({ state: 'form', token, errors: {} }));
  });

  router.post('/reset-password', async (req, res) => {
    const token = req.body.token;
    if (!isToken(token)) return res.status(400).render(RESET, view({ state: 'invalid' }));

    let password;
    try {
      ({ password } = validate(resetPasswordSchema, req.body));
    } catch (err) {
      if (err instanceof ValidationError) {
        // The link is not used up by a password that breaks the policy
        return res.status(400).render(RESET, view({ state: 'form', token, errors: err.fields }));
      }
      throw err;
    }

    const changed = await service.resetPassword(token, password, {
      securityLog,
      portal,
      request: { ipAddress: req.ip, userAgent: req.get('user-agent'), requestId: req.id },
    });
    // Used, expired, or a link for the other portal's accounts
    if (!changed) return res.status(400).render(RESET, view({ state: 'invalid' }));
    return res.redirect('/reset-password/done');
  });

  // W-06 success, leading to sign in on this portal
  router.get('/reset-password/done', (req, res) => {
    res.render(RESET, view({ state: 'done' }));
  });
}

/**
 * @param {{ sendMail?: Function, securityLog: { record: Function } }} deps
 */
export function createPasswordResetRouter({ sendMail = defaultSendMail, securityLog }) {
  if (!securityLog || typeof securityLog.record !== 'function') {
    throw new TypeError('The password reset router needs the security logger');
  }
  const { passwordResetPerIp, passwordResetPerEmail } = createRateLimiters({ securityLog });
  const router = Router();

  // W-05 Forgot password
  router.get('/forgot-password', (req, res) => {
    res.render(FORGOT, { state: 'form', values: {}, errors: {} });
  });

  // US-AUTH-08 AC3: rate-limited per IP and per email typed (AD-10)
  router.post('/forgot-password', passwordResetPerIp, passwordResetPerEmail, async (req, res) => {
    let email;
    try {
      ({ email } = validate(forgotPasswordSchema, req.body));
    } catch (err) {
      if (err instanceof ValidationError) {
        const values = { email: req.body.email };
        return res.status(400).render(FORGOT, { state: 'form', values, errors: err.fields });
      }
      throw err;
    }
    await service.requestPasswordReset(email, { sendMail });
    return res.redirect('/forgot-password/sent');
  });

  // W-05: one confirmation, identical for any email entered (AC1, MS-APP-02)
  router.get('/forgot-password/sent', (req, res) => {
    res.render(FORGOT, { state: 'sent' });
  });

  addResetRoutes(router, { securityLog, portal: 'APP' });

  return router;
}

/**
 * T-51.3, US-STF-04: W-06 on the staff portal, where a staff member sets the password from
 * a link the tech admin sent. There is no forgot-password page for staff: they ask the
 * tech admin (US-AUTH-08).
 * @param {{ securityLog: { record: Function } }} deps
 */
export function createStaffPasswordResetRouter({ securityLog }) {
  if (!securityLog || typeof securityLog.record !== 'function') {
    throw new TypeError('The staff password reset router needs the security logger');
  }
  const router = Router();
  addResetRoutes(router, { securityLog, portal: 'STAFF' });
  return router;
}
