// US-AUTH-01: registration (W-02) and email verification (W-03).
// Thin: validate, call the service, redirect (Post/Redirect/Get).
// app.js lets only the customer portal reach /signup and /verify-email
// (requirePortal('APP')), and the app-wide CSRF check runs for every POST first.
// These pages are public: visitors register before they have an account.
import { Router } from 'express';
import { validate } from '../../shared/validate.js';
import { ValidationError } from '../../shared/errors.js';
import { sendMail as defaultSendMail } from '../../shared/mail.js';
import { createRateLimiters } from '../../shared/rateLimit.js';
import { isToken, registrationSchema, resendSchema } from './validation.js';
import * as service from './service.js';

const SIGNUP = 'identity/views/signup.njk';
const CHECK_EMAIL = 'identity/views/check-email.njk';
const VERIFY = 'identity/views/verify-email.njk';

/**
 * @param {{ sendMail?: Function, securityLog: { record: Function } }} deps sendMail is
 *   injectable for tests and defaults to the shared mailer; securityLog records 429s.
 */
export function createRegistrationRouter({ sendMail = defaultSendMail, securityLog } = {}) {
  if (!securityLog || typeof securityLog.record !== 'function') {
    throw new TypeError('The registration router needs the security logger');
  }
  // NFR-SEC-05, AD-10 (registration) and EC-39 (verification resend)
  const { registrationPerIp, verificationResendPerIp, verificationResendPerEmail } =
    createRateLimiters({ securityLog });
  const router = Router();

  // W-02 Register
  router.get('/signup', (req, res) => {
    res.render(SIGNUP, { values: {}, errors: {} });
  });

  router.post('/signup', registrationPerIp, async (req, res) => {
    let input;
    try {
      input = validate(registrationSchema, req.body);
    } catch (err) {
      if (err instanceof ValidationError) {
        // Re-show what they typed, but never the password
        const values = { ...req.body };
        delete values.password;
        return res.status(400).render(SIGNUP, { values, errors: err.fields });
      }
      throw err;
    }
    await service.register(input, { sendMail });
    return res.redirect('/signup/check-email');
  });

  // W-02 "check your email": the same page for new and existing emails (AC4)
  router.get('/signup/check-email', (req, res) => {
    res.render(CHECK_EMAIL);
  });

  // W-03: the link from the email shows a button. Verifying is a POST, so the
  // GET changes nothing (link scanners in mail apps cannot use up the link).
  router.get('/verify-email', (req, res) => {
    const token = req.query.token;
    if (!isToken(token)) {
      return res.status(400).render(VERIFY, { state: 'invalid', values: {}, errors: {} });
    }
    return res.render(VERIFY, { state: 'confirm', token });
  });

  router.post('/verify-email', async (req, res) => {
    const token = req.body.token;
    if (isToken(token) && (await service.verifyEmail(token))) {
      return res.redirect('/verify-email/done');
    }
    // AC6: used, expired or unknown links no longer work
    return res.status(400).render(VERIFY, { state: 'invalid', values: {}, errors: {} });
  });

  // W-03 success
  router.get('/verify-email/done', (req, res) => {
    res.render(VERIFY, { state: 'verified' });
  });

  // W-03 "Resend link": always the same "check your email" page
  router.post(
    '/verify-email/resend',
    verificationResendPerIp,
    verificationResendPerEmail,
    async (req, res) => {
      try {
        const { email } = validate(resendSchema, req.body);
        await service.resendVerification(email, { sendMail });
      } catch (err) {
        if (err instanceof ValidationError) {
          return res
            .status(400)
            .render(VERIFY, { state: 'invalid', values: req.body, errors: err.fields });
        }
        throw err;
      }
      return res.redirect('/signup/check-email');
    },
  );

  return router;
}
