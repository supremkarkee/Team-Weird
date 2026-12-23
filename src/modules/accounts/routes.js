// US-ACC-01 W-18 Profile. Thin: who may call it, validate, call the service, redirect
// (Post/Redirect/Get). app.js mounts this router at /profile behind requirePortal('APP')
// and promptCustomerSignIn; the app-wide CSRF check runs for every POST first.
import { Router } from 'express';
import { requireRole } from '../../shared/auth.js';
import { validate } from '../../shared/validate.js';
import { ValidationError } from '../../shared/errors.js';
import { consumeFlash, setFlash } from '../../shared/flash.js';
import { profileSchema } from './validation.js';
import * as service from './service.js';

const PROFILE = 'accounts/views/profile.njk';

export const router = Router();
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
