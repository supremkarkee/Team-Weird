// T-73.4: W-44 Restore access (US-SA-02, AD-08, EC-52). app.js mounts this at /restore-access
// on the staff portal behind requireRole('SUPER_ADMIN'), and the app-wide CSRF check runs for
// every POST first. Thin: validate, call the service, redirect (Post/Redirect/Get). The
// service checks the role again and allows only garage admin and tech admin accounts.
import { Router } from 'express';
import { ConflictError, NotFoundError } from '../../shared/errors.js';
import { consumeFlash, setFlash } from '../../shared/flash.js';
import { sendMail as defaultSendMail } from '../../shared/mail.js';
import { accountIdSchema } from './validation.js';
import * as service from './accounts-service.js';

const LIST = 'staff/views/restore-access.njk';
const HOME = '/restore-access';

const ROLE_LABELS = Object.freeze({ GARAGE_ADMIN: 'Garage admin', TECH_ADMIN: 'Tech admin' });

// What W-44 says when a change is refused (409)
const REFUSAL_MESSAGES = Object.freeze({
  [service.REFUSED.NOT_ACTIVE]: 'That account is not active, so nothing was changed.',
  [service.REFUSED.NOT_DISABLED]: 'That account is not disabled, so nothing was changed.',
});

const requestOf = (req) => ({
  ipAddress: req.ip,
  userAgent: req.get('user-agent'),
  requestId: req.id,
});

/** The account ID from the URL, or a 404 before any SQL. */
function targetId(req) {
  const parsed = accountIdSchema.safeParse(req.params.id);
  if (!parsed.success) throw new NotFoundError('No such account');
  return parsed.data;
}

/** Run a W-44 change and show its result (Post/Redirect/Get). A 403 goes to the error handler. */
async function change(req, res, run, success) {
  try {
    const warning = await run();
    setFlash(req, warning ? 'warning' : 'success', warning ?? success);
  } catch (error) {
    if (!(error instanceof ConflictError && REFUSAL_MESSAGES[error.message])) throw error;
    setFlash(req, 'warning', REFUSAL_MESSAGES[error.message]);
  }
  return res.redirect(303, HOME);
}

/** @param {{ sendMail?: Function }} [deps] tests pass a fake sendMail */
export function createRestoreAccessRouter({ sendMail = defaultSendMail } = {}) {
  const router = Router();

  // W-44 Restore access: garage admin and tech admin accounts only (AD-08)
  router.get('/', async (req, res) => {
    res.set('Cache-Control', 'private, no-store');
    res.render(LIST, {
      accounts: await service.listRestorableAccounts(req.user),
      roleLabels: ROLE_LABELS,
      messages: consumeFlash(req),
    });
  });

  router.post('/:id/disable', (req, res) =>
    change(
      req,
      res,
      () => service.restoreDisable(targetId(req), req.user, { request: requestOf(req) }),
      'Account disabled. They have been signed out everywhere.',
    ),
  );

  router.post('/:id/enable', (req, res) =>
    change(
      req,
      res,
      () => service.restoreEnable(targetId(req), req.user, { request: requestOf(req) }),
      'Account re-enabled. They can sign in again.',
    ),
  );

  router.post('/:id/password-reset', (req, res) =>
    change(
      req,
      res,
      async () => {
        const { sent } = await service.restoreSendPasswordReset(targetId(req), req.user, {
          sendMail,
          request: requestOf(req),
        });
        // The reset is made (old password off, sessions ended); only the email failed
        return sent
          ? undefined
          : 'Their old password no longer works, but the reset email could not be sent. Try again.';
      },
      'Password reset sent. Their old password no longer works and they have been signed out.',
    ),
  );

  return router;
}
