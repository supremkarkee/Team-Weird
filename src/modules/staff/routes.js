// T-51.3: W-39 Staff accounts and W-40 Create staff account (US-STF-01 to US-STF-04).
// Thin: validate, call the service, redirect (Post/Redirect/Get). app.js mounts this at
// /staff-accounts on the staff portal behind requireRole('TECH_ADMIN'), and the app-wide
// CSRF check runs for every POST first. The service checks the role again.
//
// Imported by app.js directly, not through index.js, so bookings and garage can keep
// importing the staff module's index without loading identity or mail.
import { Router } from 'express';
import { validate } from '../../shared/validate.js';
import { ConflictError, NotFoundError, ValidationError } from '../../shared/errors.js';
import { consumeFlash, setFlash } from '../../shared/flash.js';
import { sendMail as defaultSendMail } from '../../shared/mail.js';
import { accountIdSchema, changeRoleSchema, createStaffSchema } from './validation.js';
import * as service from './accounts-service.js';

const LIST = 'staff/views/accounts.njk';
const CREATE = 'staff/views/create.njk';
const HOME = '/staff-accounts';

export const ROLE_LABELS = Object.freeze({
  TECHNICIAN: 'Technician',
  GARAGE_ADMIN: 'Garage admin',
  TECH_ADMIN: 'Tech admin',
});

// What W-39 says when a change is refused without being a security event (409)
const REFUSAL_MESSAGES = Object.freeze({
  [service.REFUSED.LAST_TECH_ADMIN]:
    'That would leave the garage without an active tech admin, so it was not changed.',
  [service.REFUSED.NOT_ACTIVE]: 'That account is not active, so nothing was changed.',
  [service.REFUSED.NOT_DISABLED]: 'That account is not disabled, so nothing was changed.',
  [service.REFUSED.SAME_ROLE]: 'They already have that role, so nothing was changed.',
});

const requestOf = (req) => ({
  ipAddress: req.ip,
  userAgent: req.get('user-agent'),
  requestId: req.id,
});

/**
 * T-52.3, BR-34: what W-39 says after a technician is disabled or moved to another role.
 * @param {string} done the first sentence, e.g. 'Account disabled.'
 * @param {{ bookings?: object }} result from disableStaff or changeStaffRole
 */
function afterTechnicianChange(done, result) {
  const handled = result?.bookings;
  if (!handled) return undefined; // not a technician: the usual message
  if (handled.unverified) {
    return {
      warning:
        `${done} Their future bookings could not all be checked. ` +
        'Ask the garage admin to look for bookings that need reassigning on their dashboard.',
    };
  }
  if (handled.moved + handled.flagged === 0) {
    return { success: `${done} They had no future bookings.` };
  }
  return {
    success:
      `${done} Future bookings moved to another technician: ${handled.moved}. ` +
      `Flagged for the garage admin to reassign: ${handled.flagged}.`,
  };
}

/** The account ID from the URL, or a 404 before any SQL. */
function targetId(req) {
  const parsed = accountIdSchema.safeParse(req.params.id);
  if (!parsed.success) throw new NotFoundError('No such account');
  return parsed.data;
}

/**
 * Run a W-39 change, then show its result on W-39 (Post/Redirect/Get). A 409 or 400 is
 * shown as a warning; a 403 goes to the error handler, which logs it.
 */
async function change(req, res, run, success) {
  try {
    // run() may return a warning to show instead of the success message, or
    // { success } or { warning } with a message of its own (T-52.3 booking counts)
    const result = await run();
    if (typeof result === 'string') setFlash(req, 'warning', result);
    else if (result?.warning) setFlash(req, 'warning', result.warning);
    else setFlash(req, 'success', result?.success ?? success);
  } catch (error) {
    if (error instanceof ConflictError && REFUSAL_MESSAGES[error.message]) {
      setFlash(req, 'warning', REFUSAL_MESSAGES[error.message]);
    } else if (error instanceof ValidationError) {
      setFlash(req, 'warning', Object.values(error.fields)[0] ?? 'That change was not valid.');
    } else {
      throw error; // 403s go to the error handler, which logs them (ACCESS_DENIED)
    }
  }
  return res.redirect(303, HOME);
}

/**
 * @param {{ sendMail?: Function }} [deps] tests pass a fake sendMail
 */
export function createStaffAccountsRouter({ sendMail = defaultSendMail } = {}) {
  const router = Router();

  // W-39 Staff accounts
  router.get('/', async (req, res) => {
    const accounts = await service.listStaff(req.user);
    // AD-07: W-39 explains why these buttons are off; the service refuses them anyway
    const activeTechAdmins = accounts.filter(
      (a) => a.role === 'TECH_ADMIN' && a.status === 'ACTIVE',
    ).length;
    res.render(LIST, {
      accounts,
      me: req.user.id,
      onlyOneTechAdmin: activeTechAdmins <= 1,
      roles: service.MANAGED_ROLES,
      roleLabels: ROLE_LABELS,
      messages: consumeFlash(req),
    });
  });

  // W-40 Create staff account
  router.get('/new', (req, res) => {
    res.render(CREATE, {
      values: {},
      errors: {},
      roles: service.MANAGED_ROLES,
      roleLabels: ROLE_LABELS,
    });
  });

  router.post('/', async (req, res) => {
    let input;
    try {
      input = validate(createStaffSchema, req.body);
      const { sent } = await service.createStaff(input, req.user, {
        sendMail,
        request: requestOf(req),
      });
      setFlash(
        req,
        sent ? 'success' : 'warning',
        sent
          ? `Account created for ${input.fullName}. Activation email sent.`
          : `Account created for ${input.fullName}, but the activation email could not be sent. Send them a password reset to try again.`,
      );
      return res.redirect(303, HOME);
    } catch (error) {
      if (!(error instanceof ValidationError)) throw error;
      const values = {
        fullName: req.body.fullName,
        email: req.body.email,
        role: req.body.role,
      };
      return res.status(400).render(CREATE, {
        values,
        errors: error.fields,
        roles: service.MANAGED_ROLES,
        roleLabels: ROLE_LABELS,
      });
    }
  });

  // US-STF-02 Disable or re-enable
  router.post('/:id/disable', (req, res) =>
    change(
      req,
      res,
      async () =>
        afterTechnicianChange(
          'Account disabled. They have been signed out everywhere.',
          await service.disableStaff(targetId(req), req.user, { request: requestOf(req) }),
        ),
      'Account disabled. They have been signed out everywhere.',
    ),
  );

  router.post('/:id/enable', (req, res) =>
    change(
      req,
      res,
      () => service.enableStaff(targetId(req), req.user, { request: requestOf(req) }),
      'Account re-enabled. They can sign in again.',
    ),
  );

  // US-STF-03 Change role
  router.post('/:id/role', (req, res) =>
    change(
      req,
      res,
      async () => {
        const { role } = validate(changeRoleSchema, req.body);
        return afterTechnicianChange(
          'Role changed. They have been signed out.',
          await service.changeStaffRole(targetId(req), role, req.user, {
            request: requestOf(req),
          }),
        );
      },
      'Role changed. They have been signed out, so the new role applies when they next sign in.',
    ),
  );

  // US-STF-04 Send password reset
  router.post('/:id/password-reset', (req, res) =>
    change(
      req,
      res,
      async () => {
        const { sent } = await service.sendStaffPasswordReset(targetId(req), req.user, {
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
