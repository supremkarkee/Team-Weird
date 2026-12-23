// T-50.3, US-ACC-03, W-21 Delete account. Thin: validate, call the service, redirect.
// app.js mounts createDeleteAccountRouter at /profile/delete behind requirePortal('APP')
// and promptCustomerSignIn, and accountDeletedPage at /account-deleted on the customer
// portal. The app-wide CSRF check runs for every POST first.
//
// app.js imports this file directly, not through index.js, so modules that import the
// accounts index for billing (bookings) do not also load identity, vehicles and payments.
import { Router } from 'express';
import { requireRole } from '../../shared/auth.js';
import { validate } from '../../shared/validate.js';
import { ValidationError } from '../../shared/errors.js';
import { deleteAccountSchema } from './validation.js';
import { DELETE_ACCOUNT, deleteAccount, deletionBlockers } from './delete-service.js';

const DELETE = 'accounts/views/delete.njk';
const DELETED = 'accounts/views/deleted.njk';
const WRONG_PASSWORD = { password: 'Your password is incorrect' };

function destroy(req) {
  return new Promise((resolve, reject) => {
    req.session.destroy((err) => (err ? reject(err) : resolve()));
  });
}

/**
 * @param {{ securityLog: { record: Function } }} deps the shared security logger
 */
export function createDeleteAccountRouter({ securityLog }) {
  if (!securityLog || typeof securityLog.record !== 'function') {
    throw new TypeError('The delete-account router needs the security logger');
  }
  const router = Router();
  router.use(requireRole('CUSTOMER')); // CONTRIBUTING 7.1: every route declares who may use it

  // W-21: what is deleted and what is kept; AC1, BR-41: why it cannot be deleted yet
  router.get('/', async (req, res) => {
    const blockers = await deletionBlockers(req.user.id);
    res.render(DELETE, { blockers, errors: {} });
  });

  router.post('/', async (req, res) => {
    let input;
    try {
      input = validate(deleteAccountSchema, req.body);
    } catch (err) {
      if (!(err instanceof ValidationError)) throw err;
      const blockers = await deletionBlockers(req.user.id);
      return res.status(400).render(DELETE, { blockers, errors: err.fields });
    }

    const result = await deleteAccount(req.user.id, input.password, {
      securityLog,
      request: { ipAddress: req.ip, userAgent: req.get('user-agent'), requestId: req.id },
    });

    if (result.outcome === DELETE_ACCOUNT.WRONG_PASSWORD) {
      const blockers = await deletionBlockers(req.user.id);
      return res.status(400).render(DELETE, { blockers, errors: WRONG_PASSWORD });
    }
    if (result.outcome === DELETE_ACCOUNT.BLOCKED) {
      return res.status(409).render(DELETE, { blockers: result.blockers, errors: {} });
    }

    // AC2: every session has already ended in the database; this one goes too
    await destroy(req);
    res.clearCookie('sid', { path: '/' });
    return res.redirect(303, '/account-deleted');
  });

  return router;
}

/** After a deletion: a plain confirmation that anyone may see (it shows no account data). */
export function accountDeletedPage(req, res) {
  res.render(DELETED);
}
