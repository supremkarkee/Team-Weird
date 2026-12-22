// US-AUTH-07 change my password (W-20), for any signed-in user on either portal.
// Thin: validate, call the service, redirect (Post/Redirect/Get). app.js mounts this at
// /change-password behind the portal's sign-in guard (customer or staff), and the
// app-wide CSRF check runs for every POST first.
import { Router } from 'express';
import { validate } from '../../shared/validate.js';
import { ValidationError } from '../../shared/errors.js';
import { changePasswordSchema } from './validation.js';
import * as service from './change-password-service.js';

const VIEW = 'identity/views/change-password.njk';

function promisify(req, method) {
  return new Promise((resolve, reject) => {
    req.session[method]((err) => (err ? reject(err) : resolve()));
  });
}

/** The page uses the layout of the portal it is on. */
function layoutFor(req) {
  return req.portal === 'STAFF' ? 'layouts/staff.njk' : 'layouts/customer.njk';
}

/**
 * @param {{ securityLog: { record: Function } }} deps
 */
export function createChangePasswordRouter({ securityLog }) {
  if (!securityLog || typeof securityLog.record !== 'function') {
    throw new TypeError('The change password router needs the security logger');
  }
  const router = Router();

  // W-20 Change password
  router.get('/', (req, res) => {
    res.render(VIEW, { layout: layoutFor(req), state: 'form', errors: {} });
  });

  router.post('/', async (req, res) => {
    let input;
    try {
      input = validate(changePasswordSchema, req.body);
    } catch (err) {
      if (!(err instanceof ValidationError)) throw err;
      // Passwords are never re-filled
      return res
        .status(400)
        .render(VIEW, { layout: layoutFor(req), state: 'form', errors: err.fields });
    }

    const { id, role } = req.user;
    const { outcome } = await service.changePassword(id, input, {
      securityLog,
      portal: req.portal,
      request: { ipAddress: req.ip, userAgent: req.get('user-agent'), requestId: req.id },
    });

    if (outcome === service.CHANGE_PASSWORD.WRONG_CURRENT) {
      return res.status(401).render(VIEW, {
        layout: layoutFor(req),
        state: 'form',
        errors: {},
        failure: 'Your current password is incorrect',
      });
    }

    // Every session of this account was ended in the transaction, this one included.
    // A new session ID keeps this browser signed in (NFR-SEC-04); other devices stay out.
    await promisify(req, 'regenerate');
    req.session.portal = req.portal;
    req.session.user = { id, role };
    await promisify(req, 'save');
    return res.redirect('/change-password/done');
  });

  // W-20 success state: other devices were signed out
  router.get('/done', (req, res) => {
    res.render(VIEW, { layout: layoutFor(req), state: 'done' });
  });

  return router;
}
