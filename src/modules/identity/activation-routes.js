// US-AUTH-04 staff activation (W-24) on the staff portal. Thin: validate, call the
// service, render. app.js mounts this at /activate behind requirePortal('STAFF'), and the
// app-wide CSRF check runs for every POST first. Opening the link only shows the form;
// the link is used up when the password is saved.
import { Router } from 'express';
import { validate } from '../../shared/validate.js';
import { ValidationError } from '../../shared/errors.js';
import { activationSchema, isToken } from './validation.js';
import { ACTIVATION, activateStaffAccount, activationLinkIsOpen } from './activation-service.js';

const ACTIVATE = 'identity/views/activate.njk';

/**
 * @param {{ securityLog: { record: Function } }} deps
 */
export function createActivationRouter({ securityLog }) {
  if (!securityLog || typeof securityLog.record !== 'function') {
    throw new TypeError('The activation router needs the security logger');
  }
  const router = Router();

  // W-24: the link from the email
  router.get('/', async (req, res) => {
    const { token } = req.query;
    if (!isToken(token) || !(await activationLinkIsOpen(token))) {
      return res.status(400).render(ACTIVATE, { state: 'invalid' });
    }
    return res.render(ACTIVATE, { state: 'form', token, errors: {} });
  });

  router.post('/', async (req, res) => {
    const { token } = req.body;
    if (!isToken(token)) return res.status(400).render(ACTIVATE, { state: 'invalid' });

    let input;
    try {
      input = validate(activationSchema, req.body);
    } catch (err) {
      if (!(err instanceof ValidationError)) throw err;
      // AD-01: the reason is shown; the link stays usable (it is not used up yet)
      return res.status(400).render(ACTIVATE, { state: 'form', token, errors: err.fields });
    }

    // Destructured first: written as an object key with a dotted value, the line looks
    // like a leaked password to the secret scanner (gitleaks)
    const { password } = input;
    const { outcome } = await activateStaffAccount(
      { token, password },
      {
        securityLog,
        request: { ipAddress: req.ip, userAgent: req.get('user-agent'), requestId: req.id },
      },
    );
    if (outcome !== ACTIVATION.ACTIVATED) {
      return res.status(400).render(ACTIVATE, { state: 'invalid' });
    }
    return res.redirect('/activate/done');
  });

  router.get('/done', (req, res) => {
    res.render(ACTIVATE, { state: 'done' });
  });

  return router;
}
