// US-ACC-01 W-18 Profile and US-ACC-02 W-19 Change email. Thin: who may call it, validate,
// call the service, redirect (Post/Redirect/Get). app.js mounts this router at /profile
// behind requirePortal('APP') and promptCustomerSignIn; the app-wide CSRF check runs for
// every POST first.
import { Router } from 'express';
import { requireRole } from '../../shared/auth.js';
import { validate } from '../../shared/validate.js';
import { ValidationError } from '../../shared/errors.js';
import { consumeFlash, setFlash } from '../../shared/flash.js';
import { emailChangeSchema, profileSchema } from './validation.js';
import * as service from './service.js';
import { EMAIL_CHANGE, requestEmailChange } from './email-change-service.js';

const PROFILE = 'accounts/views/profile.njk';
const CHANGE_EMAIL = 'accounts/views/change-email.njk';

/**
 * @param {{ securityLog: { record: Function }, sendMail: Function }} deps
 */
export function createProfileRouter({ securityLog, sendMail }) {
  if (!securityLog || typeof securityLog.record !== 'function') {
    throw new TypeError('The profile router needs the security logger');
  }
  if (typeof sendMail !== 'function') throw new TypeError('The profile router needs sendMail');

  const router = Router();
  router.use(requireRole('CUSTOMER')); // CONTRIBUTING 7.1: every route declares who may use it

  // W-18 Profile (US-ACC-01 AC1)
  router.get('/', async (req, res) => {
    const profile = await service.getProfile(req.user.id);
    res.render(PROFILE, {
      email: profile.email,
      values: profile,
      errors: {},
      messages: consumeFlash(req),
    });
  });

  // Save (US-ACC-01 AC2). AC3: the ID is the session's; nothing in the form can name another.
  router.post('/', async (req, res) => {
    let input;
    try {
      input = validate(profileSchema, req.body);
    } catch (err) {
      if (!(err instanceof ValidationError)) throw err;
      // W-18 validation errors: re-show what was typed; the email is always the stored one
      const { email } = await service.getProfile(req.user.id);
      const { fullName, phoneNumber, billingAddress } = req.body;
      return res.status(400).render(PROFILE, {
        email,
        values: { fullName, phoneNumber, billingAddress },
        errors: err.fields,
        messages: [],
      });
    }
    await service.updateProfile(req.user.id, input);
    setFlash(req, 'success', 'Your details have been saved.');
    return res.redirect('/profile');
  });

  // W-19 Change email (US-ACC-02)
  router.get('/email', (req, res) => {
    res.render(CHANGE_EMAIL, { state: 'form', values: {}, errors: {} });
  });

  router.post('/email', async (req, res) => {
    // Never re-fill the password
    const values = { newEmail: req.body.newEmail };
    let input;
    try {
      input = validate(emailChangeSchema, req.body);
    } catch (err) {
      if (!(err instanceof ValidationError)) throw err;
      return res.status(400).render(CHANGE_EMAIL, { state: 'form', values, errors: err.fields });
    }

    const outcome = await requestEmailChange(req.user.id, input, {
      securityLog,
      sendMail,
      request: { ipAddress: req.ip, userAgent: req.get('user-agent'), requestId: req.id },
    });
    if (outcome === EMAIL_CHANGE.WRONG_PASSWORD) {
      const errors = { currentPassword: 'Your current password is incorrect' };
      return res.status(401).render(CHANGE_EMAIL, { state: 'form', values, errors });
    }
    if (outcome === EMAIL_CHANGE.SAME_EMAIL) {
      const errors = { newEmail: 'That is already your email.' };
      return res.status(400).render(CHANGE_EMAIL, { state: 'form', values, errors });
    }
    return res.redirect('/profile/email/sent');
  });

  // W-19 "Check your new inbox to confirm": the same for a taken email (AC2)
  router.get('/email/sent', (req, res) => {
    res.render(CHANGE_EMAIL, { state: 'sent' });
  });

  return router;
}
